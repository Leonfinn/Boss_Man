// One way to show a run-derived money total (BOS-3381, class fix item 2). A run on a model Boss Man has no price for
// is stored at $0 (BOS-3208, rightly), so a total that includes it is incomplete and must never read as complete. Every
// money figure over runs is written with `MoneyFigure` (or `moneyText` where a string is needed), given the server's
// `pricedCoverage` for the same window. When some runs have no price it says so; when none are priced it shows no figure
// at all. `apps/web/test/money-figure-guard.test.tsx` fails if a page calls `usd()` on a run-derived total alone.
import { NO_LIST_PRICE_CHECK, usd, type PricedCoverage } from "../api";

const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

const runsLine = (n: number) => `${n} run${n === 1 ? "" : "s"}`;

/**
 * The words for a run-derived total (BOS-3381):
 * - every run priced (or no coverage given): just the figure, "$12.34";
 * - some unpriced: "$12.34 counted · 78 runs on kimi-k3.1-pro have no price: not counted";
 * - no priced runs at all: "no price known: cost not counted".
 * A coverage with `unpricedRuns > 0` never yields a bare figure.
 */
export function moneyParts(micros: number, coverage?: PricedCoverage): { priced: string | null; note: string | null } {
  if (!coverage || coverage.unpricedRuns <= 0) return { priced: usd(micros), note: null };
  // BOS-3485: Boss Man is reading the price from the provider's own list (a lookup failed and is retried): say so, not "no price known".
  const lookingUp = coverage.unpricedModels.length > 0 && coverage.unpricedModels.every((m) => coverage.lookingUp?.includes(m));
  const note = lookingUp
    ? coverage.pricedRuns > 0
      ? `${runsLine(coverage.unpricedRuns)} on ${coverage.unpricedModels.join(", ")} ${coverage.unpricedRuns === 1 ? "has" : "have"} a price being looked up: not counted yet`
      : "price being looked up: cost not counted yet"
    : coverage.pricedRuns > 0
      ? `${runsLine(coverage.unpricedRuns)} on ${coverage.unpricedModels.join(", ")} ${coverage.unpricedRuns === 1 ? "has" : "have"} no price: not counted`
      : "no price known: cost not counted";
  // A total that has some priced runs still shows the counted figure; one with none shows no figure at all.
  const priced = coverage.pricedRuns > 0 || micros > 0 ? usd(micros) : null;
  return { priced, note };
}

/** The whole line as plain text, for a table cell or a title attribute: "no price known: cost not counted" or "$12.34 counted · ...". */
export function moneyText(micros: number, coverage?: PricedCoverage): string {
  const { priced, note } = moneyParts(micros, coverage);
  if (!note) return priced ?? usd(micros);
  return priced ? `${priced} counted · ${note}` : note;
}

/**
 * A run-derived money total with its coverage (BOS-3381). `mono` matches the tables' figure style; the "not counted"
 * words are amber so a glance shows the figure is incomplete. `title` (a native tooltip) carries the models too.
 */
export function MoneyFigure({ micros, coverage, mono, style }: { micros: number; coverage?: PricedCoverage; mono?: boolean; style?: React.CSSProperties }) {
  const { priced, note } = moneyParts(micros, coverage);
  // A fully priced total is plain text in place (no extra element), so it reads exactly as the old `usd()` did.
  if (!note) return mono || style ? <span className={mono ? "mono" : undefined} style={style}>{priced}</span> : <>{priced}</>;
  return (
    <span style={{ color: "var(--amber-ink)", ...style }} data-testid="money-unpriced" title={note}>
      {priced ? <>{priced} counted · </> : null}
      {note}
    </span>
  );
}

/** The coverage of a single run from its stored check (BOS-3381), for a one-run figure (the Run page, a Runs row). */
export function runCoverage(r: { model?: string | null; costCheck?: string | null; inputTokens?: number | null; outputTokens?: number | null }): PricedCoverage {
  const unpriced = r.costCheck === NO_LIST_PRICE_CHECK ? 1 : 0;
  return { runs: 1, pricedRuns: unpriced ? 0 : 1, unpricedRuns: unpriced, unpricedModels: unpriced ? [r.model ?? "unknown model"] : [], unpricedTokens: unpriced ? (r.inputTokens ?? 0) + (r.outputTokens ?? 0) : 0 };
}
