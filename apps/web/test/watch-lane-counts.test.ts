// BOS-4076: watchLaneCounts, the two numbers at the top of the Board's watch lane.
import { describe, expect, it } from "vitest";
import { watchLaneCounts } from "../src/components/WatchLaneCounts";

type T = Parameters<typeof watchLaneCounts>[0][number];
const t = (systemState: string, goLiveWaiting?: boolean | null, countedWithParent?: boolean | null): T =>
  ({ systemState, goLiveWaiting, countedWithParent }) as T;

describe("watchLaneCounts", () => {
  it("is zero and zero for no tickets", () => {
    expect(watchLaneCounts([])).toEqual({ goLive: 0, watching: 0 });
  });

  it("counts a watching ticket waiting for the update as go-live, and one that is live as watching", () => {
    const counts = watchLaneCounts([t("watching", true), t("watching", true), t("watching", false), t("watching")]);
    expect(counts).toEqual({ goLive: 2, watching: 2 });
  });

  it("treats null goLiveWaiting as live, not go-live", () => {
    expect(watchLaneCounts([t("watching", null)])).toEqual({ goLive: 0, watching: 1 });
  });

  it("ignores tickets that are not in the watching state, even if flagged go-live", () => {
    const counts = watchLaneCounts([t("in_progress", true), t("review", false), t("blocked", true), t("done")]);
    expect(counts).toEqual({ goLive: 0, watching: 0 });
  });

  it("leaves out a check ticket counted with its build, in either group", () => {
    const counts = watchLaneCounts([t("watching", true, true), t("watching", false, true), t("watching", true), t("watching", false)]);
    expect(counts).toEqual({ goLive: 1, watching: 1 });
  });

  it("counts a mixed lane once per ticket", () => {
    const counts = watchLaneCounts([
      t("watching", true), t("watching", false), t("watching", true, true), t("review", true), t("watching", false), t("done"),
    ]);
    expect(counts).toEqual({ goLive: 1, watching: 2 });
  });
});
