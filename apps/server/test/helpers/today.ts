// A literal date a test compares with the real clock expires on the day nobody chose (BOS-3564): on 4 Dec a test's
// literal future blocked_until date lay in the past and every branch's quick check went red. A test that needs a date
// near today asks here, so it is always the same distance from now; the guard in scripts/check-guards.sh refuses a
// literal date that is today or still to come, without a pinned clock (2090 and later means "never" and is left alone).
const DAY_MS = 86_400_000;

/** Today in UTC, as YYYY-MM-DD. */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The day `days` from today (negative for before), as YYYY-MM-DD, read in UTC. */
export function daysFromToday(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

/** `now` moved by `days` (negative for before). */
export function daysFrom(now: Date, days: number): Date {
  return new Date(now.getTime() + days * DAY_MS);
}
