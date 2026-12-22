// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThisHost, deployerScriptLine } from "../src/pages/Settings";
import { when } from "../src/pages/Runs";

// BOS-1057: Settings → This host shows the "Deployer script" line for current, behind and unknown, and none when no report.
// BOS-2129: deployerScriptLine is also unit-tested directly here, with the clock fixed.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const view = (deployerScript: unknown) => ({
  hostName: "host01",
  reportedAt: "2026-11-10T09:00:00Z",
  ownerFacts: [],
  facts: { "paths.install": { value: "/srv/bm", source: "host", at: "2026-11-10T09:00:00Z" } },
  deployerScript,
});

describe("deployerScriptLine (BOS-2129)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
  });

  it("says current when the copy matches", () => {
    expect(deployerScriptLine({ state: "current" })).toBe("current");
  });

  it("says behind with the time it fell behind", () => {
    expect(deployerScriptLine({ state: "behind", since: "2026-11-10T08:00:00Z" })).toBe(
      `behind (since ${when("2026-11-10T08:00:00Z")}). A card in your queue has the copy steps.`,
    );
  });

  it("says behind with no time when the host gave none", () => {
    expect(deployerScriptLine({ state: "behind" })).toBe("behind. A card in your queue has the copy steps.");
  });

  it("says unknown when the host is too old to report its version", () => {
    expect(deployerScriptLine({ state: "unknown" })).toBe(
      "unknown: this host's deployer is too old to report its version. A card in your queue has the copy steps.",
    );
  });
});

describe("Deployer script line in Settings → This host", () => {
  it.each([
    [{ state: "current" }, "Deployer script: current"],
    [{ state: "behind", since: "2026-11-10T08:00:00Z" }, "Deployer script: behind"],
    [{ state: "unknown" }, "Deployer script: unknown"],
  ])("shows the line for %j", async (state, text) => {
    vi.stubGlobal("fetch", vi.fn(async () => json(view(state))));
    render(<ThisHost />);
    const line = await screen.findByTestId("deployer-script");
    expect(line.textContent).toContain(text);
  });

  // BOS-2781: staging faults get one quiet line, are absent when none, and never count as a failing check.
  it("shows a quiet staging line, not a warning, when staging containers are unhealthy or stopped", async () => {
    const at = "2026-11-10T09:00:00Z";
    const v = view({ state: "current" });
    v.facts = {
      ...v.facts,
      "check.container_status.stagingUnhealthy": { value: "1", source: "host", at },
      "check.container_status.stagingUnhealthyNames": { value: "staging-runner", source: "host", at },
      "check.container_status.stagingStopped": { value: "1", source: "host", at },
      "check.container_status.stagingStoppedNames": { value: "staging-db", source: "host", at },
    } as typeof v.facts;
    vi.stubGlobal("fetch", vi.fn(async () => json(v)));
    render(<ThisHost />);
    const line = await screen.findByTestId("staging-faults");
    expect(line.textContent).toBe("Staging: 1 container unhealthy (staging-runner); 1 container stopped (staging-db). This doesn't affect your live Boss Man.");
    expect(line.className).not.toMatch(/amber|warn|red/);
    expect(screen.queryByTestId("host-facts-problems")).toBeNull();
  });

  it("shows no staging line when there are no staging faults", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(view({ state: "current" }))));
    render(<ThisHost />);
    await screen.findByTestId("deployer-script");
    expect(screen.queryByTestId("staging-faults")).toBeNull();
  });

  // BOS-4485: a deliberately stopped add-on gets a quiet line with how to start it again, never a problem tag.
  it("shows Penpot stopped as a quiet line, not a warning", async () => {
    const at = "2026-12-21T09:00:00Z";
    const v = view({ state: "current" });
    v.facts = { ...v.facts, "addon.penpot": { value: "taken_down", source: "host", at } } as typeof v.facts;
    vi.stubGlobal("fetch", vi.fn(async () => json(v)));
    render(<ThisHost />);
    const line = await screen.findByTestId("stopped-addons");
    expect(line.textContent).toContain("design-tool (Penpot) add-on is stopped");
    expect(line.textContent).toContain("To start Penpot again");
    expect(line.className).not.toMatch(/amber|warn|red/);
    expect(screen.queryByTestId("host-facts-problems")).toBeNull();
    const facts = screen.getByTestId("host-facts");
    expect(facts.textContent).toContain("stopped on purpose");
    expect(facts.textContent).not.toContain("taken_down");
  });

  // BOS-4485 review: `stopped` (containers present, none running) stays a warning: a crashed add-on still shows as a problem.
  it("shows a crashed add-on (stopped) as a problem, not as the quiet taken-down line", async () => {
    const at = "2026-12-21T09:00:00Z";
    const v = view({ state: "current" });
    v.facts = { ...v.facts, "addon.ntfy": { value: "stopped", source: "host", at } } as typeof v.facts;
    vi.stubGlobal("fetch", vi.fn(async () => json(v)));
    render(<ThisHost />);
    const problem = await screen.findByTestId("host-facts-problems");
    expect(problem.textContent).toContain("1 add-on not running");
    expect(screen.queryByTestId("stopped-addons")).toBeNull();
  });

  it("shows no line when the host has not reported", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(view({ state: "none" }))));
    render(<ThisHost />);
    await screen.findByText("This host");
    expect(screen.queryByTestId("deployer-script")).toBeNull();
  });

  // BOS-2890 review, item 5: a report that has stopped coming is said plainly, and absent while it is fresh.
  it("says the report has gone quiet when it is stale, and shows nothing when it is fresh", async () => {
    const stale = { ...view({ state: "current" }), reportAge: { ageMs: 42 * 60_000, stale: true, reportedAt: "2026-11-10T09:00:00Z" } };
    vi.stubGlobal("fetch", vi.fn(async () => json(stale)));
    render(<ThisHost />);
    const line = await screen.findByTestId("host-report-stale");
    expect(line.textContent).toContain("The host stopped updating this report 42 minutes ago");
    expect(screen.getByTestId("host-report-stale-tag").textContent).toBe("Not updating");
    cleanup();
    const fresh = { ...view({ state: "current" }), reportAge: { ageMs: 60_000, stale: false, reportedAt: "2026-11-10T09:00:00Z" } };
    vi.stubGlobal("fetch", vi.fn(async () => json(fresh)));
    render(<ThisHost />);
    await screen.findByTestId("deployer-script");
    expect(screen.queryByTestId("host-report-stale")).toBeNull();
    expect(screen.queryByTestId("host-report-stale-tag")).toBeNull();
  });
});
