/** A run's token figures: the four kinds a run records. `cacheRead`/`cacheWrite` are optional so an older server still works. */
export type TokenCounts = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

/** The four kinds added together: the whole of what a run spends (BOS-3428). Cache tokens are more than 99% of a Claude run. */
export function tokenTotal(t: TokenCounts): number {
  return t.input + t.output + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0);
}

/** "1.9M" style, the same short words the rest of the owner screens use. */
const short = (n: number) => (n >= 1_000_000_000 ? `${(n / 1_000_000_000).toFixed(1)}B` : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** The total with its four-way split, biggest share first (BOS-3428): "1.9B tokens: 1.8B cached read · 60M cached write · 4M output · 1M input". */
export function tokenBreakdown(t: TokenCounts): string {
  const parts = [
    { n: t.cacheRead ?? 0, label: "cached read" },
    { n: t.cacheWrite ?? 0, label: "cached write" },
    { n: t.output, label: "output" },
    { n: t.input, label: "input" },
  ].sort((a, b) => b.n - a.n);
  return `${short(tokenTotal(t))} tokens: ${parts.map((p) => `${short(p.n)} ${p.label}`).join(" · ")}`;
}
