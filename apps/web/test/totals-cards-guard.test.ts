// BOS-3472 point 4: a page under apps/web/src/pages that shows a total and its parts must either draw them through
// `<Breakdown>` / `<LeftoverLine>` (so a gap is a "Not itemised" line) or be in TOTALS_CARDS (packages/shared/src/totals-cards.ts),
// whose one test checks the parts add up. `scripts/check-guards.sh totals-cards` runs this file alone.
//
// How a page is read as "shows a total and parts": three or more calls of the figure formatters (money, tokens, bytes) in
// the page's code, the same test the design names ("a list that calls healthGb/usd/the token format three or more times").
// It reads the text, not one response's shape, so a page that shows only side-by-side figures (no total of them) is named
// in NOT_A_TOTALS_CARD with why.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TOTALS_CARDS } from "@boss-man/shared";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const pagesDir = join(root, "apps/web/src/pages");

/** Figure formatters: each call is one figure on screen. */
const FIGURE_CALL = /\busd\(|<MoneyFigure\b|\bmoneyText\(|\bshortTokens\(|\btokensFull\(|\btokenTotal\(|\btokenBreakdown\(|\bhealthGb\(|\bformatBytes\(/g;
const DRAWN_THROUGH_BREAKDOWN = /<(?:Breakdown|LeftoverLine)\b/;
export const FIGURE_CALLS_MIN = 3;

/** Pages with three or more figures that are not a total and its parts, with why. Keep each reason specific. */
export const NOT_A_TOTALS_CARD: Record<string, string> = {
  "apps/web/src/pages/Agents.tsx": "per-agent and per-ticket figures in rows (cost per finished task, a ticket's cost); no total of them is shown",
  "apps/web/src/pages/Workflow.tsx": "averages per role and per week (cost per done task, mean cost) and their CSV; averages are not parts of a total",
  "apps/web/src/pages/Run.tsx": "one run's own cost, and each earlier run's cost in its row; no total of the rows is shown",
  "apps/web/src/pages/ProjectBudgetBlock.tsx": "this month and all time side by side, a forecast and caps; the token lines are tokens.ts tokenBreakdown, whose total is the four kinds added, so it can't leave a gap",
  "apps/web/src/pages/settings/Projects.tsx": "each project's monthly spend beside its cap, and the one-time cost correction's recorded/token-priced/corrected figures per month side by side; no total of them is shown",
};

/** Code only: line comments and block-comment lines are dropped, so a word in a comment never counts. */
const codeOf = (src: string) =>
  src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .map((l) => l.replace(/\s\/\/.*$/, ""))
    .join("\n");

/** The guard's finding for one page, or null. `registered` is every file a TOTALS_CARDS entry names. */
export function totalsCardFinding(path: string, source: string, registered: ReadonlySet<string>, allowed: Record<string, string> = NOT_A_TOTALS_CARD): string | null {
  const code = codeOf(source);
  const calls = code.match(FIGURE_CALL)?.length ?? 0;
  if (calls < FIGURE_CALLS_MIN) return null;
  if (DRAWN_THROUGH_BREAKDOWN.test(code) || registered.has(path) || path in allowed) return null;
  const key = path.replace(/^.*\//, "").replace(/\.tsx?$/, "").replace(/[A-Z]/g, (c, i) => `${i ? "-" : ""}${c.toLowerCase()}`);
  return [
    `${path} shows ${calls} money/token/byte figures but draws none through <Breakdown> or <LeftoverLine> and is not in TOTALS_CARDS.`,
    `  If it shows a total and its parts: build them with breakdown() (packages/shared/src/breakdown.ts), show the leftover with <LeftoverLine> or <Breakdown>, and add to TOTALS_CARDS in packages/shared/src/totals-cards.ts:`,
    `    { key: "${key}", card: "<where the owner sees it>", files: ["${path}"], fixture: () => <its builder>(<made-up input>) },`,
    `  If it only shows figures side by side (no total of them), add to NOT_A_TOTALS_CARD in apps/web/test/totals-cards-guard.test.ts:`,
    `    "${path}": "<why these figures are not parts of a total>",`,
  ].join("\n");
}

const pages = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? pages(p) : /\.tsx?$/.test(n) ? [p] : [];
  });

describe("totals-cards guard (BOS-3472)", () => {
  const registered = new Set(TOTALS_CARDS.flatMap((c) => c.files));

  it("every page that shows a total and parts draws them through <Breakdown> or is in TOTALS_CARDS", () => {
    const findings = pages(pagesDir)
      .map((abs) => totalsCardFinding(relative(root, abs), readFileSync(abs, "utf8"), registered))
      .filter((f): f is string => f !== null);
    expect(findings, findings.join("\n\n")).toEqual([]);
  });

  it("NOT_A_TOTALS_CARD names only pages that still have enough figures to need it (remove a stale entry)", () => {
    const stale = Object.keys(NOT_A_TOTALS_CARD).filter((p) => {
      try {
        return (codeOf(readFileSync(join(root, p), "utf8")).match(FIGURE_CALL)?.length ?? 0) < FIGURE_CALLS_MIN;
      } catch {
        return true;
      }
    });
    expect(stale, `remove from NOT_A_TOTALS_CARD: ${stale.join(", ")}`).toEqual([]);
  });

  it("every TOTALS_CARDS web file exists", () => {
    const missing = [...registered].filter((p) => {
      try {
        return !statSync(join(root, p)).isFile();
      } catch {
        return true;
      }
    });
    expect(missing).toEqual([]);
  });

  describe("on a made-up page", () => {
    const page = `
      export function Costs({ r }) {
        // usd( in a comment is not a figure
        return <ul><li>Total {usd(r.total)}</li><li>Ada {usd(r.ada)}</li><li>Bo {usd(r.bo)}</li></ul>;
      }`;

    it("fails a total and two parts with no <Breakdown> and no register entry, and prints the line to add", () => {
      const f = totalsCardFinding("apps/web/src/pages/TeamCosts.tsx", page, new Set(), {});
      expect(f).toContain("apps/web/src/pages/TeamCosts.tsx shows 3 money/token/byte figures");
      expect(f).toContain(`{ key: "team-costs", card: "<where the owner sees it>", files: ["apps/web/src/pages/TeamCosts.tsx"], fixture: () => <its builder>(<made-up input>) },`);
      expect(f).toContain("add to TOTALS_CARDS in packages/shared/src/totals-cards.ts");
      expect(f).toContain(`"apps/web/src/pages/TeamCosts.tsx": "<why these figures are not parts of a total>",`);
    });

    it("passes the same page once it draws through <LeftoverLine> or <Breakdown>, or is registered or allowed", () => {
      const path = "apps/web/src/pages/TeamCosts.tsx";
      expect(totalsCardFinding(path, page.replace("</ul>", `<LeftoverLine id="x" breakdown={b} format={usd} as="li" /></ul>`), new Set(), {})).toBeNull();
      expect(totalsCardFinding(path, page.replace("<ul>", "<Breakdown id='x' breakdown={b} format={usd} totalLabel='Total' /><ul>"), new Set(), {})).toBeNull();
      expect(totalsCardFinding(path, page, new Set([path]), {})).toBeNull();
      expect(totalsCardFinding(path, page, new Set(), { [path]: "side by side" })).toBeNull();
    });

    it("leaves a page with fewer than three figures alone", () => {
      expect(totalsCardFinding("apps/web/src/pages/One.tsx", "const a = usd(1); const b = usd(2);", new Set(), {})).toBeNull();
    });
  });
});
