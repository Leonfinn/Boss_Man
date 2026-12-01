import { describeRecurSchedule, type RecurSchedule } from "@boss-man/shared";

/** BOS-3263: "Tue 8 Dec, 09:00", in the browser's time zone (the same moment the server counted). */
export function recurDueText(iso: string | null | undefined): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * BOS-2485: the "Recurring" label on a standing ticket, on Board cards and the ticket page. Same `tag` style as the other card labels.
 * BOS-3263: a regular job's tag also carries its schedule and next time, or "paused".
 */
export function RecurringTag({ schedule, nextAt, paused }: { schedule?: RecurSchedule | null; nextAt?: string | null; paused?: boolean }) {
  if (!schedule) {
    return (
      <span className="tag" data-testid="recurring-tag" title="A standing job that stays on the board and repeats.">
        <span aria-hidden="true">↻ </span>
        Recurring
      </span>
    );
  }
  const words = describeRecurSchedule(schedule);
  const next = paused ? "paused" : nextAt ? `next ${recurDueText(nextAt)}` : "";
  return (
    <span className="tag" data-testid="recurring-tag" title={`A regular job: it reopens by itself ${words}.${paused ? " The schedule is paused." : ""}`}>
      <span aria-hidden="true">↻ </span>
      Recurring: {words}
      {next ? `, ${next}` : ""}
    </span>
  );
}
