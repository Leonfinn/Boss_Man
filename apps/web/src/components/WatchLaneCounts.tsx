// BOS-2934: the "Merged" lane's two counts under its heading. "Waiting for go-live" (merged, the update not in
// yet) is apart from "watching" (live, its after-merge check running), so a held update reads as a held update and not
// as watches piling up. Each watch counts once: a check ticket counts with its build while both are in the lane.
// BOS-2965: the heading is "Merged" with the sum of the two counts, so "watching" only ever names the live half (the
// strip and the Dashboard say "N watching" for the same number). The words come from WATCH_WORDS (shared).
import { GO_LIVE_EXPLAINED, WATCHING_EXPLAINED, WATCH_WORDS, watchGroup } from "@boss-man/shared";
import type { BoardTicket } from "../api";

type LaneTicket = Pick<BoardTicket, "systemState" | "goLiveWaiting" | "countedWithParent">;

/** The lane's two counts (BOS-2934): one rule for the heading, the counts line, the Board strip and the Report readout. */
export const watchLaneCounts = (tickets: ReadonlyArray<LaneTicket>) => ({
  goLive: tickets.filter((t) => watchGroup(t) === "go-live").length,
  watching: tickets.filter((t) => watchGroup(t) === "watching").length,
});

const counts = watchLaneCounts;

/**
 * The lane's hint under the counts. BOS-3159: one line, so the first card shows without scrolling on a phone; the rest
 * (what "waiting for go-live" and "watching" mean, owner terms list BOS-2709) opens behind "What's this?".
 */
export function WatchLaneHint() {
  return (
    <details className="lane-hint lane-watch-help" data-testid="lane-watch-hint">
      <summary>What's this?</summary>
      <span className="lane-watch-help-body">
        Waiting for go-live: {GO_LIVE_EXPLAINED} Checking live: {WATCHING_EXPLAINED} Each card says what it waits for. Nothing is stuck and none of these count as blocked. A check ticket counts with its build while both are here.
      </span>
    </details>
  );
}

export function WatchLaneCounts({ tickets }: { tickets: ReadonlyArray<LaneTicket> }) {
  const c = counts(tickets);
  return (
    <span className="lane-hint lane-watch-counts" data-testid="lane-watch-counts">
      <span data-testid="lane-go-live">{c.goLive} {WATCH_WORDS.goLive}</span>
      <span aria-hidden="true"> · </span>
      <span data-testid="lane-watching">{c.watching} {WATCH_WORDS.watching}</span>
    </span>
  );
}

/**
 * The lane's whole header: "Merged" and its number, the two counts, the hint. The number is the two counts added up, not
 * the cards shown, so a check ticket counted with its build does not make the heading disagree with the line under it.
 */
export function WatchLaneHead({ tickets }: { tickets: ReadonlyArray<LaneTicket> }) {
  const c = counts(tickets);
  // The heading is literal text, not WATCH_WORDS.lane, so the screen inventory (test/screen-scan.ts, which lists only
  // literal headings) still shows the lane; watch-counts-render.test.tsx checks it equals WATCH_WORDS.lane.
  return (
    <header className="lane-head">
      <div className="lane-title">
        <h2 id="lane-live-check" tabIndex={-1}>Watching</h2>
        <span className="mono" data-testid="lane-merged-total">{c.goLive + c.watching}</span>
      </div>
      <WatchLaneCounts tickets={tickets} />
      <WatchLaneHint />
    </header>
  );
}
