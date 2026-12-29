// BOS-4468 (T2 of BOS-4433): work-in-hand count, company limit, 7-day merge rate, and the calm pause/resume notice
// shown on the Board and Workflow report whenever ordinary starts pause at the company's work-in-hand limit.
import { formatMergedPerDay, workInHandPauseLine, workInHandPaused, type WorkInHandSummary } from "@boss-man/shared";

export function WorkInHandBar({ summary, companyId }: { summary: WorkInHandSummary; companyId?: string }) {
  const paused = workInHandPaused(summary);
  const pauseLine = workInHandPauseLine(summary);
  const rate = formatMergedPerDay(summary.mergedPerDay);
  const limitTitle = summary.kept > 0
    ? `Company limit is ${summary.limit}, with the last ${summary.kept} ${summary.kept === 1 ? "place" : "places"} kept for urgent work, live fixes, or tickets that started work waits on.`
    : `Company limit is ${summary.limit}.`;
  const mergedTitle = summary.mergedLast7Days === 0
    ? "No tickets merged in the last 7 days."
    : `${summary.mergedLast7Days} ${summary.mergedLast7Days === 1 ? "ticket" : "tickets"} merged in the last 7 days.`;
  return (
    <div className="wih-wrap" data-testid="board-work-in-hand">
      <div className="wih-strip" role="group" aria-label="Work in hand">
        <span className={`wih-pill${paused ? " paused" : ""}`} data-testid="wih-count" title="Started tasks not yet merged, done or cancelled across the whole company.">
          Work in hand <b>{summary.count}</b>
        </span>
        <span className="wih-pill" data-testid="wih-limit" title={limitTitle}>
          Limit <b>{summary.limit}</b>
          {summary.kept > 0 ? <span className="wih-sub">({summary.kept} kept)</span> : null}
        </span>
        <span className="wih-pill" data-testid="wih-merged-per-day" title={mergedTitle}>
          Merged <span><b>{rate}</b>/day</span>
        </span>
      </div>
      {pauseLine && (
        <div className="banner start-wait wih-pause" role="status" data-testid="board-wih-pause">
          <span className="wih-pause-text">
            <span className="ico" aria-hidden="true">⏸</span>
            <span>{pauseLine}</span>
          </span>
          {companyId ? (
            <a className="wih-pause-link" href="#/workflow">
              Workflow report
            </a>
          ) : null}
        </div>
      )}
    </div>
  );
}
