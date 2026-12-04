// BOS-3477: the words for the merge line's "last one expected by" time, one function for the server's note, the web banner
// and the Merge queue page, so they can never say different things.
//
// The time covers only the tickets Boss Man itself checks and merges (running checks, those queued for a slot or a seat,
// and those waiting on GitHub). Tickets still in review, with an agent or with the owner are in the line too, but nothing
// honest can be said about when they land, so the sentence says so instead of letting one time read as "all of them".
// When the last recorded estimates were far off (merge-estimates.ts), the time is not shown at all.

/** The last recorded estimates were off by more than the limit on average: the time is withheld. */
export type EstimateUnreliable = { /** How many recorded estimates it rests on. */ count: number; /** The average gap in minutes. */ avgGapMin: number };

export type EstimateWordsInput = {
  /** Everything in the merge line (mergeQueue.inLine); falls back to `waiting` when the line is only what Boss Man merges. */
  inQueue?: number;
  waiting: number;
  /** How many tickets the time covers (running + queued + waiting on GitHub). Absent from an older server: no split is said. */
  covered?: number;
  etaAt?: string | null;
  unreliable?: EstimateUnreliable | null;
};

/** How many tickets of the line the time does not cover: in review, with an agent or with the owner. */
export function uncoveredCount(s: Pick<EstimateWordsInput, "inQueue" | "waiting" | "covered">): number {
  if (s.covered === undefined) return 0;
  return Math.max(0, (s.inQueue ?? s.waiting) - s.covered);
}

/** "the other 7 are still in review or with an agent or you, so no time for those yet" (one is "the other 1 is"). */
export function uncoveredText(n: number): string {
  return `the other ${n} ${n === 1 ? "is" : "are"} still in review or with an agent or you, so no time for ${n === 1 ? "that one" : "those"} yet`;
}

/**
 * The estimate clause of the merging-slowly sentence, starting with a comma: ", the last one Boss Man is checking or merging
 * expected by about 19:48; the other 7 are still in review or with an agent or you, so no time for those yet".
 * `clock` turns an ISO time into HH:MM (the server says UTC, the web the viewer's own time).
 */
export function slowEstimateClause(s: EstimateWordsInput, clock: (iso: string) => string): string {
  if (s.unreliable) return `, no reliable estimate yet (the last ${s.unreliable.count} were off by ${s.unreliable.avgGapMin} min on average)`;
  if (!s.etaAt) return ", no estimate yet";
  const rest = uncoveredCount(s);
  if (!rest) return `, the last one expected by about ${clock(s.etaAt)}`;
  return `, the last one Boss Man is checking or merging expected by about ${clock(s.etaAt)}; ${uncoveredText(rest)}`;
}

/**
 * The Merge queue page's line about the whole line's time: the same words as the banner, so the two never differ.
 * Null when there is nothing to say (no time and no verdict against one).
 */
export function lineEstimateText(s: EstimateWordsInput, clock: (iso: string) => string): string | null {
  if (s.unreliable) return `No reliable estimate yet: the last ${s.unreliable.count} were off by ${s.unreliable.avgGapMin} min on average.`;
  if (!s.etaAt) return null;
  const rest = uncoveredCount(s);
  const covered = s.covered === undefined ? null : s.covered;
  const first = covered === null || !rest ? `Everything in the line is expected to have landed by about ${clock(s.etaAt)}` : `The ${covered} Boss Man is checking or merging ${covered === 1 ? "is" : "are"} expected to have landed by about ${clock(s.etaAt)}`;
  const upFirst = rest ? ` ${uncoveredText(rest)[0]!.toUpperCase()}${uncoveredText(rest).slice(1)}.` : "";
  return `${first} (from the usual check time and GitHub wait).${upFirst}`;
}
