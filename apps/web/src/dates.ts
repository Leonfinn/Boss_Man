/**
 * "until" and "Blocked until" dates (BOS-3138, BOS-3052 P5 and P16), in words in the browser's own zone: "1 Dec" or
 * "2 Dec, 17:37", never "12/1/2026" (which reads as 1 December or 12 January depending on the reader) and never seconds.
 * It is the same form the Board's other cards and the run lists already use ("2 Dec, 17:37"), so a date reads the same
 * on both screens. The year appears only when it is not this year, wherever the day would otherwise be alone.
 */
const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const dayWithYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const year = new Intl.DateTimeFormat("en-GB", { year: "numeric" });

const words = (d: Date, now: Date) => (year.format(d) === year.format(now) ? day : dayWithYear).format(d);

/** A day on its own: "1 Dec", or "1 Dec 2027" when it is not this year. */
export function dayWords(iso: string, now: Date = new Date()): string {
  return words(new Date(iso), now);
}

/** A day and a time of day, without seconds: "2 Dec, 17:37", or "2 Dec 2027, 17:37" when it is not this year. */
export function dayAndTimeWords(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  return `${words(d, now)}, ${time.format(d)}`;
}
