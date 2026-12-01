// BOS-3263: a regular job's schedule. A recurring ticket may carry one of these; the server's minute sweep reopens the
// ticket at the next time and wakes its assignee. Times are in the server's own time zone (Date's local fields), the
// zone the owner sees on the host; the web shows the next due time in the browser's zone, which is the same instant.

export type RecurSchedule =
  /** Every N hours from the moment the schedule was set (fixed slots, so a slow day does not shift the next one). */
  | { kind: "hours"; every: number }
  /** A weekday (0 = Sunday .. 6 = Saturday) at HH:MM. */
  | { kind: "weekly"; weekday: number; time: string }
  /** A day of the month (1..31; a shorter month uses its last day) at HH:MM. */
  | { kind: "monthly"; day: number; time: string };

export const RECUR_MAX_HOURS = 24 * 366;
const HOUR_MS = 3_600_000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The schedule as typed in by a person or an agent, or the reason it is not one. Extra keys are dropped. */
export function parseRecurSchedule(input: unknown): { ok: true; schedule: RecurSchedule } | { ok: false; error: string } {
  if (!input || typeof input !== "object") return { ok: false, error: "A schedule is an object: { kind: \"hours\", every }, { kind: \"weekly\", weekday, time } or { kind: \"monthly\", day, time }." };
  const s = input as Record<string, unknown>;
  const time = (): string | null => (typeof s.time === "string" && TIME.test(s.time) ? s.time : null);
  if (s.kind === "hours") {
    if (typeof s.every !== "number" || !Number.isInteger(s.every) || s.every < 1 || s.every > RECUR_MAX_HOURS) return { ok: false, error: `"every" is a whole number of hours, 1 to ${RECUR_MAX_HOURS}.` };
    return { ok: true, schedule: { kind: "hours", every: s.every } };
  }
  if (s.kind === "weekly") {
    if (typeof s.weekday !== "number" || !Number.isInteger(s.weekday) || s.weekday < 0 || s.weekday > 6) return { ok: false, error: "\"weekday\" is 0 (Sunday) to 6 (Saturday)." };
    const t = time();
    if (!t) return { ok: false, error: "\"time\" is 24-hour HH:MM, for example 09:00." };
    return { ok: true, schedule: { kind: "weekly", weekday: s.weekday, time: t } };
  }
  if (s.kind === "monthly") {
    if (typeof s.day !== "number" || !Number.isInteger(s.day) || s.day < 1 || s.day > 31) return { ok: false, error: "\"day\" is the day of the month, 1 to 31." };
    const t = time();
    if (!t) return { ok: false, error: "\"time\" is 24-hour HH:MM, for example 09:00." };
    return { ok: true, schedule: { kind: "monthly", day: s.day, time: t } };
  }
  return { ok: false, error: "\"kind\" is hours, weekly or monthly." };
}

/** Plain words for the ticket page and the board card. */
export function describeRecurSchedule(s: RecurSchedule): string {
  if (s.kind === "hours") return s.every === 1 ? "every hour" : s.every % 24 === 0 ? (s.every === 24 ? "every day" : `every ${s.every / 24} days`) : `every ${s.every} hours`;
  if (s.kind === "weekly") return `every ${WEEKDAYS[s.weekday]} at ${s.time}`;
  return `on day ${s.day} of each month at ${s.time}`;
}

const at = (y: number, m: number, d: number, time: string): Date => {
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  return new Date(y, m, d, hh, mm, 0, 0);
};

/**
 * The first due time strictly after `after`. For "hours" the slots are fixed from `anchor` (the time the schedule was set
 * or last fired): anchor + k * N hours. A server that was down across several slots still gets just one next time, after `after`.
 */
export function nextRecurDue(s: RecurSchedule, after: Date, anchor: Date = after): Date {
  if (s.kind === "hours") {
    const step = s.every * HOUR_MS;
    const gone = after.getTime() - anchor.getTime();
    const k = gone < 0 ? 1 : Math.floor(gone / step) + 1;
    return new Date(anchor.getTime() + k * step);
  }
  if (s.kind === "weekly") {
    for (let i = 0; i <= 8; i++) {
      const d = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i);
      if (d.getDay() !== s.weekday) continue;
      const c = at(d.getFullYear(), d.getMonth(), d.getDate(), s.time);
      if (c.getTime() > after.getTime()) return c;
    }
    return new Date(after.getTime() + 7 * 24 * HOUR_MS); // unreachable for a valid schedule
  }
  // Monthly: the day is clamped to the month's length (day 31 in April is the 30th).
  for (let i = 0; i <= 13; i++) {
    const y = after.getFullYear() + Math.floor((after.getMonth() + i) / 12);
    const m = (after.getMonth() + i) % 12;
    const last = new Date(y, m + 1, 0).getDate();
    const c = at(y, m, Math.min(s.day, last), s.time);
    if (c.getTime() > after.getTime()) return c;
  }
  return new Date(after.getTime() + 31 * 24 * HOUR_MS); // unreachable for a valid schedule
}
