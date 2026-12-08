// BOS-3381 criterion 3: a page must not show a run-derived money total with a bare `usd()` and no coverage. A run on a
// model Boss Man has no price for is stored at $0 (BOS-3208), so a bare total reads as complete when it is not. Every
// such total is written with the shared `MoneyFigure`/`moneyText` plus the server's `pricedCoverage`. This test is a text
// scan, not a parser: it finds each `usd(...)` call on a run-derived total and requires that same statement to use a
// coverage-aware way to show it, so one covered figure can't hide a bare one elsewhere on the page.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const PAGES = join(SRC, "pages");

/**
 * The money-total names that are derived from runs (the server's run/cost-event roll-ups). A bare `usd(<name>)` on one
 * of these is a total that can be incomplete. Individual per-row amounts (`r.costMicros`, `t.micros`) and costs that
 * are not run money (a cap `limitMicros`, a grant `grantMicros`) are deliberately not here.
 */
export const RUN_DERIVED_TOTALS = [
  "monthMicros",
  "totalMicros",
  "monthCostMicros",
  "spentMicros",
  "costPerDoneMicros",
  "ownCostPerDoneMicros",
  "costPerFinishedMicros",
  "meanCostMicros",
  "totalSpentMicros",
  // A model/agent table's summed total (BOS-3381 review): `all` = the model table's total, `prevAll` its previous
  // period; both are sums of run money.
  "all",
  "prevAll",
];

/** A total that is the provider's own credit usage (`s.credit.spentMicros`), not run money, so it is not run-derived. */
const NOT_RUN_MONEY = /\bcredit\b/;

/**
 * Blank out a page's CSV-export builder functions: a CSV cell is a raw number in a named column, not a money figure a
 * screen shows, so those calls are not the guard's business. The function's declaration line names `…Csv`, and its body
 * ends at the matching closing brace.
 */
export function stripCsvFunctions(source: string): string {
  // A one-line CSV row helper (`const statsCsvRow = …`) is blanked too: its `usd()` calls only feed buildCsv.
  let out = source.replace(/^(\s*const\s+\w*Csv\w*\s*=.*)$/gm, (line) => " ".repeat(line.length));
  const re = /(?:export\s+)?function\s+(\w*Csv\w*)\s*\(/g;
  let m: RegExpExecArray | null;
  const ranges: Array<[number, number]> = [];
  while ((m = re.exec(source))) {
    let i = m.index;
    let depth = 0;
    let seen = false;
    for (; i < source.length; i++) {
      if (source[i] === "{") {
        depth++;
        seen = true;
      } else if (source[i] === "}") {
        depth--;
        if (seen && depth === 0) {
          i++;
          break;
        }
      }
    }
    ranges.push([m.index, i]);
    re.lastIndex = i;
  }
  for (const [a, b] of ranges) out = out.slice(0, a) + source.slice(a, b).replace(/[^\n]/g, " ") + out.slice(b);
  return out;
}

export type Offence = { file: string; line: number; name: string; text: string };

/** Calls of `usd(<expr>)` in `source` whose argument is a run-derived total, ignoring comments. `line` is 1-based. */
export function bareTotals(source: string): Array<{ line: number; name: string; text: string; statement: string }> {
  const out: Array<{ line: number; name: string; text: string; statement: string }> = [];
  // Work on the source with comments blanked so a commented-out call never counts.
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const code = noBlock
    .split("\n")
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");
  // Each `usd(` with its balanced argument.
  const re = /\busd\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let end = open;
    for (let i = open; i < code.length; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const arg = code.slice(open + 1, end).trim();
    const name = runTotalName(arg);
    if (!name) continue;
    const line = code.slice(0, m.index).split("\n").length;
    // The line the call sits on. In a page one figure is written on its own line, so a covered figure on another line
    // never hides it; a line that shows a run total with coverage names MoneyFigure/moneyText/coverage beside it.
    const statement = code.split("\n")[line - 1] ?? "";
    out.push({ line, name, text: source.split("\n")[line - 1]?.trim() ?? "", statement });
  }
  return out;
}

/** Which run-derived total an argument is, or null. `usd(monthMicros)` / `usd(s.monthMicros)` name it; a cap or grant doesn't. */
function runTotalName(arg: string): string | null {
  if (NOT_RUN_MONEY.test(arg)) return null;
  for (const name of RUN_DERIVED_TOTALS) {
    if (new RegExp(`(^|[^\\w$])${name}($|[^\\w$])`).test(arg)) {
      // Name the whole path (`prev.totalMicros`) when the argument is a plain one, so the failure is easy to find.
      return /^[\w$]+(\.[\w$]+)*$/.test(arg) ? arg : name;
    }
  }
  return null;
}

/** Whether a statement shows its figure with coverage: the shared component, its text form, or a coverage prop beside it. */
export function statementCovered(statement: string): boolean {
  return /\bMoneyFigure\b/.test(statement) || /\bmoneyText\b/.test(statement) || /\bcoverage\b/.test(statement);
}

/**
 * The Funding card's own coverage mechanism (BOS-3377): its spend totals are run money and the `UnpricedRuns` line just
 * below them names the unpriced models and their tokens, so those totals are not bare. This is the one page where a
 * sibling line (not the figure itself) carries the coverage, and Rod's review kept it.
 */
export function fileUsesUnpricedRuns(source: string): boolean {
  return /<UnpricedRuns\b/.test(source);
}

/** Every page (and page folder) file that shows a bare run-derived total without coverage in the same statement. */
export function scanPages(dir: string = PAGES): Offence[] {
  const offences: Offence[] = [];
  for (const file of walk(dir)) {
    if (!/\.(tsx?|jsx?)$/.test(file) || file.includes(".test.")) continue;
    const src = stripCsvFunctions(readFileSync(file, "utf8"));
    const fundingLine = fileUsesUnpricedRuns(src);
    for (const b of bareTotals(src)) {
      if (statementCovered(b.statement)) continue;
      // Only the Funding card's own spend totals are covered by its `UnpricedRuns` line; a bare figure on any other page
      // is still an offence, so its line can't hide another page's bare total.
      if (fundingLine && /totalSpentMicros|totalMicros|spentMicros/.test(b.name)) continue;
      offences.push({ file: relative(SRC, file).split("\\").join("/"), line: b.line, name: b.name, text: b.text });
    }
  }
  return offences;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    .sort();
}

describe("money figure guard (BOS-3381)", () => {
  it("no page shows a run-derived money total with a bare usd() and no coverage", () => {
    const offences = scanPages();
    expect(
      offences.map((o) => `${o.file}:${o.line} usd(${o.name})`),
      "These pages show a run-derived total without coverage. Use MoneyFigure/moneyText with the server's pricedCoverage.",
    ).toEqual([]);
  });

  it("the scan fails on a page that mixes a covered figure with a bare one", () => {
    // A page that shows its total with MoneyFigure but one figure elsewhere with a bare usd(): the covered one must not
    // hide the bare one, so this is an offence.
    const mixed = `export function Mixed({ total, prev }) {\n  return (\n    <div>\n      <MoneyFigure micros={total} coverage={c} />\n      <p>Before: {usd(prev.totalMicros)}</p>\n    </div>\n  );\n}`;
    const offences = bareTotals(mixed).filter((b) => !statementCovered(b.statement));
    expect(offences.map((b) => b.name)).toEqual(["prev.totalMicros"]);
  });

  it("a bare usd() on a run-derived total alone is an offence; the MoneyFigure version is not", () => {
    const broken = `export function Broken() { return <p>Spent: {usd(monthMicros)}</p>; }`;
    expect(bareTotals(broken).filter((b) => !statementCovered(b.statement)).map((b) => b.name)).toEqual(["monthMicros"]);
    const fixed = `export function Fixed() { return <MoneyFigure micros={monthMicros} coverage={c} />; }`;
    expect(bareTotals(fixed).filter((b) => !statementCovered(b.statement))).toEqual([]);
  });

  it("ignores a bare usd() on money that is not a run total (a cap or a grant)", () => {
    const ok = `export function F() { return <p>{usd(limitMicros)} of {usd(grantMicros)}</p>; }`;
    expect(bareTotals(ok)).toEqual([]);
  });
});
