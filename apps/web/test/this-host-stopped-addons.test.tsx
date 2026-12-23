import { describe, expect, it } from "vitest";
import { reportedProblems } from "../src/pages/settings/ThisHost";
import type { HostFactsView } from "../src/host-facts-display";

// BOS-4485: a deliberately stopped add-on is not counted as a problem on Settings → This host.
const view = (facts: Record<string, string>): HostFactsView => ({
  hostName: "host-a",
  reportedAt: "2026-12-21T09:00:00Z",
  ownerFacts: [],
  facts: Object.fromEntries(Object.entries(facts).map(([k, value]) => [k, { value, source: "host" as const, at: "2026-12-21T09:00:00Z" }])),
});

describe("This host problems with add-ons stopped on purpose vs crashed (BOS-4485)", () => {
  it("does not count addon.penpot = taken_down as an add-on not running", () => {
    const p = reportedProblems(view({ "addon.penpot": "taken_down", "addon.ntfy": "running" }));
    expect(p.addonsDown).toEqual([]);
    expect(p).toEqual({ missing: [], failing: [], addonsDown: [] });
  });

  it("still counts a crashed add-on whose containers exist but are not running (stopped)", () => {
    const p = reportedProblems(view({ "addon.penpot": "taken_down", "addon.ntfy": "stopped" }));
    expect(p.addonsDown).toEqual(["ntfy"]);
  });

  it("still counts an add-on that never got set up", () => {
    const p = reportedProblems(view({ "addon.penpot": "not_set_up" }));
    expect(p.addonsDown).toEqual(["penpot"]);
  });

  it("a healthy host where every container log has a size limit has nothing missing on This host (BOS-4108)", () => {
    const p = reportedProblems(
      view({
        "container.bm-server-1.memoryBytes": "754974720",
        "container.bm-server-1.memoryLimitBytes": "2147483648",
        "container.bm-server-1.logBytes": "52428800",
        "container.bm-server-1.logLimitBytes": "52428800",
        "container.bm-db-1.memoryBytes": "268435456",
        "container.bm-db-1.logBytes": "10485760",
        "container.bm-db-1.logLimitBytes": "10485760",
      }),
    );
    expect(p).toEqual({ missing: [], failing: [], addonsDown: [] });
  });
});
