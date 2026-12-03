// BOS-3119: the Board's Merged lane and the counts reported from it are one rule (mergedLaneCounts), so a figure can't
// disagree with the lane the owner reads. A check ticket whose build is itself in the lane counts once, with the build.
import { describe, expect, it } from "vitest";
import { mergedLaneCounts } from "@boss-man/shared";
import { watchingWords } from "../src/ticket-wait-line";

const merged = { systemState: "watching", mergeCommit: "a".repeat(40) };

describe("Merged lane counts (BOS-3119)", () => {
  it("counts waiting for go-live and watching apart, never one combined total", () => {
    const lane = [
      { ...merged, goLiveWaiting: true }, // merged, held for the server update
      { ...merged, goLiveWaiting: false }, // live, its after-merge check running
      { ...merged }, // live, no go-live flag
    ];
    expect(mergedLaneCounts(lane)).toEqual({ goLive: 1, watching: 2 });
  });

  it("counts a check ticket with its build while the build is in the lane too, and alone once the build has left", () => {
    const check = { systemState: "watching", checksParentMerged: true, countedWithParent: true };
    expect(mergedLaneCounts([{ ...merged }, check])).toEqual({ goLive: 0, watching: 1 });
    expect(mergedLaneCounts([check])).toEqual({ goLive: 0, watching: 0 });
    expect(mergedLaneCounts([{ ...merged }, { ...check, countedWithParent: false }])).toEqual({ goLive: 0, watching: 2 });
  });

  it("follows the Board's filter, so the figure matches what is shown", () => {
    const lane: Array<{ systemState: string; mergeCommit: string; goLiveWaiting?: boolean }> = [{ ...merged, goLiveWaiting: true }, { ...merged }];
    expect(mergedLaneCounts(lane, (t) => !t.goLiveWaiting)).toEqual({ goLive: 0, watching: 1 });
  });

  it("names the watch end on a card with no date of its own, when it shares its build's watch", () => {
    // BOS-3119: a split-out check ticket used to say only what it waits for, with no date.
    const end = new Date(Date.now() + 3 * 86_400_000);
    expect(watchingWords({ watchingFor: "No stuck alerts for a week", liveAt: "2026-12-01T09:00:00Z", mergedAt: "2026-12-01T09:00:00Z" })).toMatch(/Watching for: No stuck alerts for a week · until .+ \(14-day default\)$/);
    expect(watchingWords({ watchingFor: "x", watchUntil: end.toISOString(), watchEndsAt: end.toISOString() })).not.toContain("14-day default");
  });
});
