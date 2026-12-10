// BOS-3534 (DR-089 part B): the single component for every pulsing or green "working now" mark in apps/web.
// Its live figure (`liveCount`) is required (never optional), so a caller cannot fall back to a green pulsing
// "in progress" pill without live-run data. At 0 live runs, nothing pulses and nothing is painted working-green.
// The `live-signal` guard (apps/web/test/live-signal-guard.test.ts, scripts/check-guards.sh live-signal) rejects
// any pulse or working-now styling outside this file.

export type LiveWorkMarkProps =
  | {
      /** Strip pill on the Board and Dashboard (WorkStands). */
      variant: "pill";
      /** Live-run count from the server's shared figure (workingAgents on Board, stats.running on Dashboard). Required. */
      liveCount: number;
      /** Words after the bold count when liveCount > 0 (e.g. "being worked on now" or "agent working now"). */
      liveText: string;
      /** Link target for the pill (e.g. "#/agents" on Dashboard; omitted on Board). */
      href?: string;
      /** Hide the idle pill when the Board strip already shows an idle In progress button (one row on a phone). */
      hideWhenIdle?: boolean;
    }
  | {
      /** Inline status line on a Board ticket card. */
      variant: "card";
      /** Number of live runs on this ticket (`t.working?.length ?? 0`). Required; renders nothing at 0. */
      liveCount: number;
      /** Text naming the live run(s), e.g. "Alice working". */
      label: string;
    };

export function LiveWorkMark(props: LiveWorkMarkProps) {
  const live = props.liveCount > 0;
  if (props.variant === "card") {
    if (!live) return null;
    return (
      <span className="working" role="status" data-live-work-mark="card">
        <span className="pulse-dot" aria-hidden="true" />
        {props.label}
      </span>
    );
  }
  if (!live && props.hideWhenIdle) return null;
  return (
    <a className={`standing-item working${live ? "" : " idle"}`} href={props.href} data-testid="standing-working" data-live-work-mark="pill">
      <span aria-hidden="true" className="standing-icon">{live ? "●" : "○"}</span>
      {live ? (
        <>
          <b>{props.liveCount}</b> {props.liveText}
        </>
      ) : (
        "Nobody working now"
      )}
    </a>
  );
}
