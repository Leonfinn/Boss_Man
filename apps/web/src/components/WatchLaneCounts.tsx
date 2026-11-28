// BOS-2934: the "Merged, watching" lane's two counts under its heading. "Waiting for go-live" (merged, the update not in
// yet) is apart from "watching" (live, its after-merge check running), so a held update reads as a held update and not
// as watches piling up. Each watch counts once: a check ticket counts with its build while both are in the lane.
import { GO_LIVE_EXPLAINED, watchGroup } from "@boss-man/shared";
import type { BoardTicket } from "../api";

/** The lane's hint under the counts. It says what "waiting for go-live" means (owner terms list, BOS-2709). */
export function WatchLaneHint() {
  return (
    <span className="lane-hint" data-testid="lane-watch-hint">
      Already merged. Waiting for go-live: {GO_LIVE_EXPLAINED} Each card says what it waits for. Nothing is stuck and none of these count as blocked. A check ticket counts with its build while both are here.
    </span>
  );
}

export function WatchLaneCounts({ tickets }: { tickets: ReadonlyArray<Pick<BoardTicket, "systemState" | "mergeCommit" | "checksParentMerged" | "goLiveWaiting" | "countedWithParent">> }) {
  const goLive = tickets.filter((t) => watchGroup(t) === "go-live").length;
  const watching = tickets.filter((t) => watchGroup(t) === "watching").length;
  return (
    <span className="lane-hint lane-watch-counts" data-testid="lane-watch-counts">
      <span data-testid="lane-go-live">{goLive} waiting for go-live</span>
      <span aria-hidden="true"> · </span>
      <span data-testid="lane-watching">{watching} watching</span>
    </span>
  );
}
