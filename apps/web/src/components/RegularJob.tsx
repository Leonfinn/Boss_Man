import { useEffect, useState } from "react";
import { describeRecurSchedule, RECUR_MAX_HOURS, type RecurSchedule } from "@boss-man/shared";
import { recurDueText } from "./RecurringTag";

/** A label above its field, so a narrow page never puts a label at the end of one line and its field on the next. */
const FIELD = { display: "grid", gap: 2 } as const;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
type Kind = RecurSchedule["kind"];

/**
 * BOS-3263: the regular-job panel on the ticket page, shown for a ticket marked Recurring. It says when the job reopens next
 * and lets the owner set, change, pause, resume or remove the schedule. Times are the server's time zone; the next time shown
 * is the same moment in the browser's.
 */
export function RegularJob({ schedule, nextAt, paused, state, busy, save }: { schedule: RecurSchedule | null; nextAt: string | null; paused: boolean; state: string; busy: boolean; save: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [kind, setKind] = useState<Kind>(schedule?.kind ?? "hours");
  const [every, setEvery] = useState(schedule?.kind === "hours" ? String(schedule.every) : "24");
  const [weekday, setWeekday] = useState(schedule?.kind === "weekly" ? schedule.weekday : 1);
  const [day, setDay] = useState(schedule?.kind === "monthly" ? String(schedule.day) : "1");
  const [time, setTime] = useState(schedule && schedule.kind !== "hours" ? schedule.time : "09:00");
  // The form follows the saved schedule when it changes from outside (a reload, the CEO changed it).
  useEffect(() => {
    if (!schedule) return;
    setKind(schedule.kind);
    if (schedule.kind === "hours") setEvery(String(schedule.every));
    if (schedule.kind === "weekly") {
      setWeekday(schedule.weekday);
      setTime(schedule.time);
    }
    if (schedule.kind === "monthly") {
      setDay(String(schedule.day));
      setTime(schedule.time);
    }
  }, [schedule]);

  const built = (): RecurSchedule | null => {
    if (kind === "hours") {
      const n = Number(every);
      return Number.isInteger(n) && n >= 1 && n <= RECUR_MAX_HOURS ? { kind, every: n } : null;
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
    if (kind === "weekly") return { kind, weekday, time };
    const d = Number(day);
    return Number.isInteger(d) && d >= 1 && d <= 31 ? { kind, day: d, time } : null;
  };
  const next = built();
  const same = !!schedule && !!next && JSON.stringify(schedule) === JSON.stringify(next);

  return (
    <section className="regular-job" aria-label="Regular job" data-testid="regular-job" style={{ display: "grid", gap: 8, fontSize: 14 }}>
      <div>
        <strong>Regular job</strong>{" "}
        {schedule ? (
          <span data-testid="regular-job-summary">
            reopens by itself {describeRecurSchedule(schedule)}
            {paused ? ". The schedule is paused, so it will not reopen." : nextAt ? `. Next: ${recurDueText(nextAt)}.` : "."}
          </span>
        ) : (
          <span className="muted">No schedule yet: it is only labelled Recurring. Give it one and Boss Man reopens it for you and wakes its assignee.</span>
        )}
        {schedule && !paused && state !== "done" && state !== "blocked" && state !== "backlog" && state !== "watching" && (
          <span className="muted"> It is still being worked, so a time that comes now is skipped, not queued.</span>
        )}
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
        <div style={FIELD}>
          <label htmlFor="t-regular-kind">Repeats</label>
          <select id="t-regular-kind" value={kind} disabled={busy} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="hours">Every few hours</option>
            <option value="weekly">Every week</option>
            <option value="monthly">Every month</option>
          </select>
        </div>
        {kind === "hours" && (
          <div style={FIELD}>
            <label htmlFor="t-regular-every">Every (hours)</label>
            <input id="t-regular-every" type="number" min={1} max={RECUR_MAX_HOURS} value={every} disabled={busy} onChange={(e) => setEvery(e.target.value)} style={{ width: 90 }} />
          </div>
        )}
        {kind === "weekly" && (
          <div style={FIELD}>
            <label htmlFor="t-regular-weekday">On</label>
            <select id="t-regular-weekday" value={weekday} disabled={busy} onChange={(e) => setWeekday(Number(e.target.value))}>
              {DAYS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </div>
        )}
        {kind === "monthly" && (
          <div style={FIELD}>
            <label htmlFor="t-regular-day">Day of the month</label>
            <input id="t-regular-day" type="number" min={1} max={31} value={day} disabled={busy} onChange={(e) => setDay(e.target.value)} style={{ width: 90 }} />
          </div>
        )}
        {kind !== "hours" && (
          <div style={FIELD}>
            <label htmlFor="t-regular-time">At (server time, 24-hour)</label>
            <input id="t-regular-time" type="text" inputMode="numeric" placeholder="09:00" value={time} disabled={busy} onChange={(e) => setTime(e.target.value)} style={{ width: 80 }} />
          </div>
        )}
        <button type="button" className="btn primary" disabled={busy || !next || same} onClick={() => next && void save({ recurSchedule: next })}>
          Save schedule
        </button>
        {schedule && (
          <button type="button" className="btn" disabled={busy} onClick={() => void save({ recurPaused: !paused })}>
            {paused ? "Resume schedule" : "Pause schedule"}
          </button>
        )}
        {schedule && (
          <button type="button" className="btn" disabled={busy} onClick={() => void save({ recurSchedule: null })}>
            Remove schedule
          </button>
        )}
      </div>
    </section>
  );
}
