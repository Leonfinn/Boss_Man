// BOS-3381 criterion 3: a page must not show a run-derived money total with a bare `usd()` and no coverage. A run on a
// model Boss Man has no price for is stored at $0 (BOS-3208), so a bare total reads as complete when it is not. Every
// such total is written with the shared `MoneyFigure`/`moneyText` plus the server's `pricedCoverage` (or, on the Funding
// card, the `UnpricedRuns` line it already carried). This test is a text scan, not a parser: it looks for the known
// run-derived total names handed straight to `usd(`, and requires the same page to use a coverage-aware way to show it.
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
  "meanCostMicros",
  "totalSpentMicros",
];

export type Offence = { file: string; line: number; name: string; text: string };

/** Calls of `usd(<one of RUN_DERIVED_TOTALS>)` in `source`, ignoring comments. */
export function bareTotals(source: string): Array<{ line: number; name: string; text: string }> {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Array<{ line: number; name: string; text: string }> = [];
  const lines = noBlock.split("\n");
  lines.forEach((raw, i) => {
    const code = raw.replace(/(^|[^:"'`])\/\/.*$/, "$1");
    for (const name of RUN_DERIVED_TOTALS) {
      // usd(monthMicros) or usd(s.monthMicros) / usd(a.month.costMicros is NOT matched (different name) — only the exact
      // total names, optionally behind a `.` access, and not as a substring of a longer identifier.
      const re = new RegExp(`\\busd\\(\\s*[\\w.$]*\\b${name}\\b\\s*\\)`);
      if (re.test(code)) out.push({ line: i + 1, name, text: raw.trim() });
    }
  });
  return out;
}

/** Whether a page shows these figures with coverage: it uses the shared component, or (Funding) the unpriced-runs line. */
export function hasCoverage(source: string): boolean {
  return /\bMoneyFigure\b/.test(source) || /\bmoneyText\b/.test(source) || /\bUnpricedRuns\b/.test(source);
}

/** Every page (and page folder) file that shows a bare run-derived total without coverage. */
export function scanPages(dir: string = PAGES): Offence[] {
  const offences: Offence[] = [];
  for (const file of walk(dir)) {
    if (!/\.(tsx?|jsx?)$/.test(file) || file.includes(".test.")) continue;
    const src = readFileSync(file, "utf8");
    // A page that shows its figures with the shared component is clean; one that still passes a run-derived total to a
    // bare `usd()` is the offence. `UnpricedRuns` counts only where it is that page's coverage mechanism (Funding).
    const bare = bareTotals(src);
    if (bare.length === 0 || hasCoverage(src)) continue;
    for (const b of bare) offences.push({ file: relative(SRC, file).split("\\").join("/"), ...b });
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

  it("the scan fails on a deliberate break (a page that calls usd() on a run-derived total alone)", () => {
    // A made-up page that shows a month total with a bare usd() and no coverage anywhere.
    const broken = `export function Broken() { return <p>Spent: {usd(monthMicros)}</p>; }`;
    const bare = bareTotals(broken);
    expect(bare.map((b) => b.name)).toEqual(["monthMicros"]);
    expect(hasCoverage(broken)).toBe(false);
    // And the fixed version, with the shared component, is not an offence.
    const fixed = `import { MoneyFigure } from "../components/MoneyFigure";\nexport function Fixed() { return <MoneyFigure micros={monthMicros} coverage={c} />; }`;
    expect(hasCoverage(fixed)).toBe(true);
  });

  it("ignores a bare usd() on money that is not a run total (a cap or a grant)", () => {
    const ok = `export function F() { return <p>{usd(limitMicros)} of {usd(grantMicros)}</p>; }`;
    expect(bareTotals(ok)).toEqual([]);
  });
});
