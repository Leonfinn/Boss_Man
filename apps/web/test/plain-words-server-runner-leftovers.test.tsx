// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckQueueSetting, ServerPanel } from "../src/pages/Settings";
import { BiggestTables, tableWords } from "../src/pages/settings/System";
import { RUNNER_ADDONS } from "@boss-man/shared";

// BOS-3981: the last internal words BOS-3647 left on Settings → Server and runner. Each one now reads in the owner's
// words, and the technical name is gone from the screen (a colour may stay as a small tag).

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings → Updates → Server health: the biggest parts of the database (BOS-3981)", () => {
  it("names the tables the owner knows, with no table name on the screen", () => {
    cleanup();
    render(<BiggestTables tables={[{ name: "decisions", bytes: 0 }, { name: "runs", bytes: 0 }, { name: "check_jobs", bytes: 0 }, { name: "runner_events", bytes: 0 }, { name: "notifications", bytes: 0 }]} />);
    const line = screen.getByTestId("health-tables");
    expect(line.textContent).not.toMatch(/decisions|check_jobs|runner_events|_/);
    expect(line.textContent).toMatch(/^Biggest parts of the database now: decision cards 0 MB, runs 0 MB, check records 0 MB, runner messages 0 MB, notifications 0 MB\.$/);
  });

  it("BOS-3476: shows each part's change in 7 days when a week-old reading names it, and nothing when it does not", () => {
    cleanup();
    render(<BiggestTables tables={[{ name: "runs", bytes: 3 * 1024 ** 3, weekAgoBytes: 2 * 1024 ** 3 }, { name: "decisions", bytes: 1024 ** 3, weekAgoBytes: null }]} />);
    expect(screen.getByTestId("health-tables").textContent).toMatch(/^Biggest parts of the database now: runs 3\.0 GB \(\+1\.0 GB in 7 days\), decision cards 1\.0 GB\.$/);
  });

  it("a table with no worded name falls back to 'other records'", () => {
    expect(tableWords("some_new_table")).toBe("other records");
    cleanup();
    render(<BiggestTables tables={[{ name: "some_new_table", bytes: 1024 }]} />);
    expect(screen.getByTestId("health-tables").textContent).toMatch(/other records/);
  });
});

describe("Settings → Limits and checks: the background-merge help (BOS-3981)", () => {
  it("says 'agents that do background work', not 'background-lane'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ slots: 1, maxSlots: 8, defaultSlots: 1, runnersTooOld: [], laneAgeMinutes: 120, defaultLaneAgeMinutes: 120 })));
    render(<CheckQueueSetting />);
    await screen.findByLabelText(/Background checks give way for/);
    expect(document.body.textContent).not.toMatch(/lane/i);
    expect(document.body.textContent).toMatch(/Approved work from agents that do background work lets newer ordinary work merge first/);
  });
});

describe("Settings → This server: the two server copies in plain words (BOS-3981)", () => {
  it("leads with 'Two server copies', 'Live copy' and 'Spare copy'; the colour stays as a tag and 'Standby' is gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/api/health")) return json({ role: "leader", version: "1", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z", colour: "blue" });
        if (url.endsWith("/api/bluegreen")) return json({ enabled: true, self: "blue", colours: [{ colour: "blue", up: true, role: "leader", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z" }, { colour: "green", up: true, role: "standby", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z" }] });
        if (url.endsWith("/api/daily-backup")) return json({ lastAt: "2026-11-30T09:00:00.000Z", failed: null, stale: false });
        return json([]);
      }),
    );
    render(<ServerPanel />);
    const role = await screen.findByTestId("server-role");
    const dts = [...role.querySelectorAll("dt")].map((d) => d.textContent ?? "");
    expect(dts.some((t) => t.startsWith("Server copies"))).toBe(true);
    expect(dts.some((t) => t.startsWith("Blue/green"))).toBe(false);
    expect(role.textContent).toMatch(/Two server copies: on\. This page comes from the live copy/);
    expect(role.textContent).toMatch(/Live copy/);
    expect(role.textContent).toMatch(/Spare copy/);
    expect(role.textContent).not.toMatch(/Standby/);
    // The colour is still there, as a small tag after the words.
    const tags = [...role.querySelectorAll(".tag")].map((t) => t.textContent);
    expect(tags).toContain("blue");
    expect(tags).toContain("green");
  });
});

describe("Settings → Runner: the Safari engine add-on (BOS-3981)", () => {
  it("describes what the add-on is for; the owner's words carry no shell command or require(...)", () => {
    const addon = RUNNER_ADDONS.find((a) => a.id === "webkit")!;
    expect(addon.summary).toMatch(/^Safari's engine, run without a screen/);
    expect(addon.summary).not.toMatch(/playwright|require\(|--device/);
    // The command is still there for agents, just not on the owner's screen.
    expect(addon.how).toMatch(/playwright screenshot -b webkit/);
  });
});
