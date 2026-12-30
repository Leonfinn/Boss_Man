// BOS-3855 (ticket F of six from BOS-3847, section 4): the guard over every card-raising place in the server.
// It parses every TypeScript file and checks every object literal that carries options beside a recommended answer
// (recommendedOption or recommended), however it is held (a call argument, an array element, a variable or a .map
// return), with named exceptions for read-outs and schemas. It fails when:
//   - a card with two or more buttons has no Why line (recommendedWhy), so adding a new card kind without one fails;
//   - a recommended answer that can be read statically is not one of the buttons (recursively all branches of ?:);
//   - a Why line is the bare words "the safe choice" without saying what stays unchanged.
// "Got it" one-button cards and cards whose recommendation is deliberately empty (NO_RECOMMENDATION = "") are allowed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";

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
    const [, b, c] = tri;
    const y = stringValues(b, new Set(seen));
    const z = stringValues(c, new Set(seen));
    if (!y || !z) return null;
    return new Set([...y, ...z]);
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
    const [, b, c] = tri;
    const y = optionValues(b, new Set(seen));
    const z = optionValues(c, new Set(seen));
    if (!y || !z) return null;
    return new Set([...y, ...z]);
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
  return stringValues(e, seen);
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

type Node = { type: string; start: number; end: number; [key: string]: any };

/** Every object literal in the file with the chain of its parent nodes (nearest first). */
function objectNodes(code: string): Array<{ node: Node; up: Node[] }> {
  const out: Array<{ node: Node; up: Node[] }> = [];
  const visit = (n: Node, up: Node[]) => {
    if (n.type === "ObjectExpression") out.push({ node: n, up });
    const next = [n, ...up];
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) {
        for (const x of v) if (x && typeof x === "object" && typeof (x as Node).type === "string") visit(x as Node, next);
      } else if (v && typeof v === "object" && typeof (v as Node).type === "string") visit(v as Node, next);
    }
  };
  visit(parseAst(code, { lang: "ts" }) as unknown as Node, []);
  return out;
}

const keyOf = (p: Node): string | undefined => (p.computed ? undefined : (p.key?.name ?? p.key?.value));

/** The top-level property values of an object literal, as source text, by key. */
function propTexts(obj: Node, code: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of obj.properties as Node[]) {
    if (p.type !== "Property") continue;
    const k = keyOf(p);
    if (k) m.set(k, code.slice(p.value.start, p.value.end).trim());
  }
  return m;
}

/** Whether an object literal, or an object spread into it, carries this property. */
function hasKeyDeep(n: Node, key: string): boolean {
  if (n.type === "ObjectExpression" && (n.properties as Node[]).some((p) => p.type === "Property" && keyOf(p) === key)) return true;
  for (const v of Object.values(n)) {
    if (Array.isArray(v)) {
      if (v.some((x) => x && typeof x === "object" && typeof (x as Node).type === "string" && hasKeyDeep(x as Node, key))) return true;
    } else if (v && typeof v === "object" && typeof (v as Node).type === "string" && hasKeyDeep(v as Node, key)) return true;
  }
  return false;
}

/** The nearest call around an object literal, as source text (without comments), or "". */
function enclosingCallee(up: Node[], code: string): string {
  for (const n of up) if (n.type === "CallExpression") return code.slice(n.callee.start, n.callee.end).replace(/\s+/g, " ").trim();
  return "";
}

/** Whether a call raises one of Boss Man's own alerts (its input's `why` is the ladder reason, not the Why line). */
function isAlertCall(callee: string): boolean {
  return callee === "alert" || /(?:^|\.)alerts\.raise$/.test(callee) || /\.alert$/.test(callee);
}

/** Whether a call writes a card straight into the decisions table; there the column is recommendedWhy, never why. */
function isDbWriteCall(callee: string): boolean {
  return /\.values$/.test(callee) || (/\.set$/.test(callee) && /(?:^|\.)update\s*\(/.test(callee));
}

/** Named objects that carry options beside a recommendation but are read-outs, schemas or table columns, never a card. */
const READ_OUTS: Array<{ file: string; name: string; match: (p: Map<string, string>) => boolean }> = [
  { file: "db/schema.ts", name: "the decisions table columns", match: (p) => !!p.get("recommendedOption")?.includes("text(") },
  { file: "mcp-decisions.ts", name: "the decisions tool input schema", match: (p) => !!p.get("options")?.startsWith("z.") },
  { file: "mcp-watchdog.ts", name: "the watchdog tool input schema", match: (p) => !!p.get("options")?.startsWith("z.") },
  { file: "mcp.ts", name: "the raise_decision input schema", match: (p) => !!p.get("options")?.startsWith("z.") },
  { file: "services/decisions.ts", name: "the decisions tool card read-out", match: (p) => p.has("answeredAt") && p.has("status") && !!p.get("recommended")?.includes("d.recommendedOption") },
  { file: "services/decisions.ts", name: "the duplicate-card select shape", match: (p) => p.get("options") === "decisions.options" && p.get("recommendedOption") === "decisions.recommendedOption" },
  { file: "mcp-pa.ts", name: "the PA decisions list read-out", match: (p) => p.has("waitingOn") },
];

type Problem = { file: string; at: number; kind: "no-why" | "not-an-option" | "bare-safe" | "long-why"; text: string };

function scan(file: string, code: string): { cards: number; problems: Problem[] } {
  const problems: Problem[] = [];
  let cards = 0;
  for (const { node, up } of objectNodes(code)) {
    const p = propTexts(node, code);
    const recKey = p.has("recommendedOption") ? "recommendedOption" : p.has("recommended") ? "recommended" : null;
    const callee = enclosingCallee(up, code);
    const alertCall = isAlertCall(callee);
    if (!p.has("options") || (!recKey && !alertCall)) continue;
    // Arguments to the Why-line helpers and the host-check audit record are read-outs, not cards.
    if (/(?:^|\.)recommendedWhyLine$/.test(callee) || /(?:^|\.)recommendedMissingFromOptions$/.test(callee) || /(?:^|\.)recordOwnerHostChecks$/.test(callee)) continue;
    if (READ_OUTS.some((r) => file.endsWith(r.file) && r.match(p))) continue;
    const body = code.slice(node.start, node.end);
    cards++;
    const optsExpr = p.get("options")!;
    // alert-ladder.ts fills in "Got it" as the recommended answer when an alert call gives none.
    const recExpr = recKey ? p.get(recKey)! : '"Got it"';
    const dbWrite = isDbWriteCall(callee);
    const allowWhyKey = !alertCall && !dbWrite;
    const hasWhy = hasKeyDeep(node, "recommendedWhy") || (allowWhyKey && hasKeyDeep(node, "why"));
    const single = isSingleOption(optsExpr);
    const opts = optionValues(optsExpr);
    // A recommended answer that is deliberately empty (NO_RECOMMENDATION) means no tag, so no Why is needed.
    const recVals = stringValues(recExpr);
    const warnsOnlyEmpty = recVals && [...recVals].every((x) => x === "");
    if (!single && !warnsOnlyEmpty && !hasWhy) {
      problems.push({ file, at: node.start, kind: "no-why", text: body.slice(0, 180) });
    }
    if (opts && recVals) {
      for (const x of recVals) {
        if (x && !opts.has(x)) problems.push({ file, at: node.start, kind: "not-an-option", text: `${x} not in [${[...opts].join(", ")}]` });
      }
    }
    for (const key of allowWhyKey ? ["recommendedWhy", "why"] : ["recommendedWhy"]) {
      if (!p.has(key)) continue;
      const values = stringValues(p.get(key)!);
      if (!values) continue;
      for (const w of values) {
        const cleaned = w.replace(/\s+/g, " ").trim().toLowerCase();
        if (cleaned === "the safe choice" || cleaned === "the safe choice.") problems.push({ file, at: node.start, kind: "bare-safe", text: w });
        if (key === "recommendedWhy" && w.length > 160) problems.push({ file, at: node.start, kind: "long-why", text: w });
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
    // An alert call that omits `recommended` gets "Got it" from the ladder, so two other buttons fail both rules unless it gives that answer and a Why line.
    const alertDefault = scan("[alert default]", `alerts.raise({ companyId, question: "Which?", options: ["Yes", "No"], why: "only the owner can act" })`);
    expect(alertDefault.problems.map((p) => p.kind)).toEqual(expect.arrayContaining(["no-why", "not-an-option"]));
    const alertGotIt = scan("[alert got it]", `alerts.raise({ companyId, question: "Noted?", options: ["Got it"] })`);
    expect(alertGotIt.problems).toEqual([]);
    const alertGotItWithReason = scan("[alert got it with reason]", `alerts.raise({ companyId, question: "Which?", options: ["Got it", "Other"], recommendedWhy: "Got it changes nothing" })`);
    expect(alertGotItWithReason.problems).toEqual([]);
    const decisionsWhy = scan("[decisions.raise]", `decisions.raise({ companyId, agentId, question: "Which?", options: ["Yes", "No"], recommended: "Yes", why: "yes keeps the work as it is" })`);
    expect(decisionsWhy.problems).toEqual([]);
    const ternaryRecommendation = scan("[ternary recommendation]", `db.insert(decisions).values({ options: ["Yes", "No"], recommendedOption: condition ? "Yes" : "Maybe", recommendedWhy: condition ? "the safe choice" : "No keeps the work as it is" })`);
    expect(ternaryRecommendation.problems.map((p) => p.kind)).toEqual(expect.arrayContaining(["not-an-option", "bare-safe"]));
  });

  it("scans cards held in a .map return, an array or a variable, not only a direct call argument", () => {
    const mapBuilt = scan("[map]", `db.insert(decisions).values(items.map((f) => ({ companyId, question: "Which?", options: ["Keep", "Drop"], recommendedOption: "Keep" })))`);
    expect(mapBuilt.problems.map((p) => p.kind)).toContain("no-why");
    const mapBuiltOk = scan("[map ok]", `db.insert(decisions).values(items.map((f) => ({ companyId, question: "Which?", options: ["Keep", "Drop"], recommendedOption: "Keep", recommendedWhy: "keeping it leaves the work as it is" })))`);
    expect(mapBuiltOk.problems).toEqual([]);
    const inVariable = scan("[variable]", `const ask = { options: ["Yes", "No"], recommendedOption: "Yes" }; db.insert(decisions).values(ask);`);
    expect(inVariable.problems.map((p) => p.kind)).toContain("no-why");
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
