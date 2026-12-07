// The latest time a five-field cron line (as in a GitHub workflow's `schedule:`) was due, in UTC (BOS-3246, `schedule-missed`).
// Pure: no clock, no I/O. Supports what workflows use: `*`, numbers, `a-b`, lists, and steps (`*/n`, `a-b/n`, `a/n`).
// Month and weekday names (JAN, MON) are not supported and make the line "unreadable" (null), which the caller treats as
// "cannot check this one", never as a miss.

type Field = { values: Set<number>; star: boolean };

function parseField(src: string, min: number, max: number): Field | null {
  // not state: a local built and returned by this call.
  const values = new Set<number>();
  let star = false;
  for (const part of src.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1 || !range) return null;
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
      if (stepText === undefined) star = true;
    } else if (/^\d+-\d+$/.test(range)) {
      [lo, hi] = range.split("-").map(Number) as [number, number];
    } else if (/^\d+$/.test(range)) {
      lo = Number(range);
      hi = stepText === undefined ? lo : max;
    } else return null;
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values, star };
}

/** The cron line's fields, or null when it is not a plain five-field line this file reads. */
export function parseCron(line: string): { minute: Field; hour: Field; dom: Field; month: Field; dow: Field } | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parseField(parts[0]!, 0, 59);
  const hour = parseField(parts[1]!, 0, 23);
  const dom = parseField(parts[2]!, 1, 31);
  const month = parseField(parts[3]!, 1, 12);
  const dowRaw = parseField(parts[4]!, 0, 7);
  if (!minute || !hour || !dom || !month || !dowRaw) return null;
  // 7 is Sunday too.
  const dow: Field = { star: dowRaw.star, values: new Set([...dowRaw.values].map((v) => v % 7)) };
  return { minute, hour, dom, month, dow };
}

/** How far back to look: a yearly line is not something a workflow is checked for; a monthly one (31 days) is. */
const LOOK_BACK_DAYS = 35;

/**
 * The latest minute at or before `now` (UTC) that the line fires, or null when the line is unreadable or never fires in the
 * last 35 days. As in cron, when both day-of-month and weekday are restricted, either one matching is enough.
 */
export function lastFire(line: string, now: Date): Date | null {
  const c = parseCron(line);
  if (!c) return null;
  const t = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  for (let i = 0; i <= LOOK_BACK_DAYS * 1440; i++) {
    const d = new Date(t.getTime() - i * 60_000);
    if (!c.minute.values.has(d.getUTCMinutes()) || !c.hour.values.has(d.getUTCHours()) || !c.month.values.has(d.getUTCMonth() + 1)) continue;
    const domOk = c.dom.values.has(d.getUTCDate());
    const dowOk = c.dow.values.has(d.getUTCDay());
    const dayOk = c.dom.star || c.dow.star ? domOk && dowOk : domOk || dowOk;
    if (dayOk) return d;
  }
  return null;
}

/** The `cron:` lines of a workflow file's `schedule:` list (text, not a YAML parse: the lines are plain `- cron: "..."`). */
export function cronLines(workflowText: string): string[] {
  const out: string[] = [];
  const lines = workflowText.split(/\r?\n/);
  let inSchedule = false;
  let scheduleIndent = -1;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (/^\s*schedule:\s*$/.test(line)) {
      inSchedule = true;
      scheduleIndent = indent;
      continue;
    }
    if (!inSchedule) continue;
    if (indent <= scheduleIndent) {
      inSchedule = false;
      continue;
    }
    const m = /^\s*-?\s*cron:\s*["']?([^"']+?)["']?\s*$/.exec(line);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}
