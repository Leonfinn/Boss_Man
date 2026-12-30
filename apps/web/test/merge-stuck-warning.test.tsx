// @vitest-environment jsdom
// BOS-4671: the banner and the Dashboard's Merges line say stuck only when the server's verdict does. The side-menu
// badge and the notifier are held to the same verdict in apps/server/test/merge-stuck-warning.test.ts.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { healthLines } from "../src/components/DashboardPanels";
import { MergesStuckBanner, pausedSummary, slowSummary, stuckSummary, type MergeHealthView, type MergeLine } from "../src/components/MergesStuckBanner";

afterEach(cleanup);

const since = new Date(Date.now() - 60 * 60_000).toISOString();
const lines: MergeLine[] = [
  { state: "healthy" },
  { state: "stuck", cause: "check_too_long", title: "The merge check of APP-1 has written nothing for 21 min", reason: "APP-1 has stopped making progress: its check looks hung", fix: "Open its check log.", others: 0 },
  { state: "over_capacity", waiting: 21, inQueue: 26, etaMinutes: null, lastLandedAt: since, advice: null },
  { state: "held_behind_fix", held: 2, fixes: [], since },
  { state: "paused", reason: "a server update", since, until: since, inUse: 5, slots: 5 },
];

describe.each(lines)("merge line $state", (line) => {
  const stuck = line.state === "stuck";
  const view: MergeHealthView = { waitingCount: 21, lineCount: 26, stuckCount: stuck ? 1 : 0, line };

  it("the banner warns only when the verdict is stuck", () => {
    render(<MergesStuckBanner stuck={stuckSummary(view)} slow={slowSummary(view)} paused={pausedSummary(view)} />);
    expect(screen.queryByText(/Merges are stuck/) !== null).toBe(stuck);
  });

  it("the Dashboard Merges line says stuck only when the verdict is stuck", () => {
    const merges = healthLines({ health: null, merges: view, stuck: stuckSummary(view), slow: slowSummary(view), running: 0, companyId: "c1" }).find((l) => l.key === "merges")!;
    expect(merges.state === "Merges stuck").toBe(stuck);
    expect(merges.tone === "bad").toBe(stuck);
    if (!stuck) expect(merges.text).not.toMatch(/(?<!none )stuck/i);
  });
});
