// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckQueueSetting, ServerPanel } from "../src/pages/Settings";
import { stagingCheckWords, stagingResultLine, stagingSmokeWords, swapTryLine } from "../src/pages/settings/System";

// BOS-3647: Settings → Server and runner says things in plain words. The four files are read here so a code, a script
// name or a stored value cannot creep back onto a screen. A copy box (<code className="mono">) is left out of the scan:
// the merge-train switch shows the technical name on purpose, and a command box is where a command belongs.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.join(HERE, "..", "src");
const REPO = path.join(HERE, "..", "..", "..");

/** The text a screen can show: JSX text and string literals, with the contents of a mono copy box removed. */
function ownerFacingText(file: string): string {
  const source = readFileSync(file, "utf8");
  // Drop comment lines (and /** */ blocks): a ticket number in a code comment is not shown to the owner.
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .map((line) => line.replace(/\s\/\/.*$/, ""))
    .join("\n");
  // Drop <code className="mono">…</code> contents: they are the technical name or a command the owner copies.
  const withoutCopyBoxes = withoutComments.replace(/<code[^>]*>[\s\S]*?<\/code>/g, "");
  // Drop class names (className="…" / className={`…`}): a CSS class is not text on the screen. The template form
  // contains ${…}, so allow one level of nested braces.
  const withoutClassNames = withoutCopyBoxes.replace(/className=(?:"[^"]*"|\{(?:[^{}]|\{[^{}]*\})*\})/g, "");
  const literals: string[] = [];
  const jsxText = /(?:>|\{)(\s*[A-Za-z][^<>{}]*?)(?=<|\{)/g;
  for (const m of withoutClassNames.matchAll(jsxText)) literals.push(m[1] ?? "");
  for (const m of withoutClassNames.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)) literals.push(m[1] ?? "");
  for (const m of withoutClassNames.matchAll(/`([^`\\]*(?:\\.[^`\\]*)*)`/g)) literals.push(m[1] ?? "");
  return literals.join("\n");
}

const FILES = [
  path.join(WEB_SRC, "pages", "settings", "System.tsx"),
  path.join(WEB_SRC, "pages", "settings", "Runner.tsx"),
  path.join(WEB_SRC, "pages", "settings", "ThisHost.tsx"),
  path.join(REPO, "apps", "server", "src", "routes", "server-admin.ts"),
];

describe("Settings → Server and runner: owner-facing words (BOS-3647)", () => {
  const banned: Array<[string, RegExp]> = [
    ["a ticket number", /BOS-\d+/],
    ["the word colour", /colour/i],
    ["the launcher's variable name", /BOSSMAN_LAUNCHER/],
    ["'for the merge train'", /for the merge train/i],
    ["'at a concurrency limit'", /at a concurrency limit/i],
    ["a signal sent by hand", /SIGUSR2/],
  ];
  for (const file of FILES) {
    it(`${path.basename(file)} has none of the banned words outside a copy box`, () => {
      const text = ownerFacingText(file);
      for (const [what, re] of banned) {
        expect(text, `${what} in ${path.basename(file)}`).not.toMatch(re);
      }
    });
  }
});

describe("Settings → Server and runner: stored values read in words (BOS-3647)", () => {
  it("walks every stored staging result through the staging line, and none is printed with an underscore", () => {
    const stored = ["deployed", "failed", "rejected", "running", "held", "rolled_back", "some_new_value"];
    for (const result of stored) {
      const line = stagingResultLine(result, "A reason from the host.");
      expect(line).not.toMatch(/_/);
      expect(line).not.toBe(`${result}.`);
      expect(line.endsWith("A reason from the host.")).toBe(true);
    }
    // The values the page words: "rolled_back" reads as plain words, not the kept value.
    expect(stagingResultLine("rolled_back", "x")).toBe("The last staging request ended in a way this page has no words for (reference: rolled back). x");
    expect(stagingResultLine("rejected", "x")).toBe("The last staging request was turned down. x");
  });

  it("walks every stored smoke-check result through the smoke summary and each check line, none with an underscore", () => {
    for (const smoke of ["passed", "failed", "skipped", null, undefined]) {
      expect(stagingSmokeWords(smoke)).not.toMatch(/_/);
    }
    expect(stagingSmokeWords("passed")).toBe("all passed");
    expect(stagingSmokeWords("failed")).toBe("some failed");
    for (const result of ["pass", "fail", "rolled_back"]) {
      expect(stagingCheckWords(result)).not.toMatch(/^(pass|fail|rolled_back)$/);
    }
    expect(stagingCheckWords("pass")).toBe("passed");
    expect(stagingCheckWords("fail")).toBe("failed");
  });

  it("a runner switch outcome the page has no words for reads as a sentence with the stored value as a reference, never bare", () => {
    expect(swapTryLine({ slug: "fernleaf", n: 2, outcome: "recreated" })).toBe("Switching fernleaf's runner, attempt 2: worked");
    expect(swapTryLine({ slug: "fernleaf", n: 2, outcome: "failed" })).toBe("Switching fernleaf's runner, attempt 2: failed");
    const odd = swapTryLine({ slug: "fernleaf", n: 2, outcome: "some_new_value" });
    expect(odd).not.toMatch(/: some_new_value$/);
    expect(odd).toBe("Switching fernleaf's runner, attempt 2: ended in a way this page has no words for (reference: some_new_value)");
  });
});

describe("Settings → Checks: the Limits field and the out-of-date runner line (BOS-3647)", () => {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the Limits field reads 'Background checks give way for (minutes, 0 to 1440)'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ slots: 1, maxSlots: 8, defaultSlots: 1, runnersTooOld: [], laneAgeMinutes: 120, defaultLaneAgeMinutes: 120 })));
    render(<CheckQueueSetting />);
    const field = await screen.findByLabelText(/Background checks give way for/);
    expect((field as HTMLInputElement).id).toBe("check-lane-age");
    expect(screen.queryByText(/Background lane gives way for/)).toBeNull();
  });

  it("with an out-of-date runner, the line under the merge-order setting says merges go one at a time until the runners are updated", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ slots: 1, maxSlots: 8, defaultSlots: 1, runnersTooOld: [], train: true, runnersTooOldForTrain: ["fernleaf"] })));
    render(<CheckQueueSetting />);
    const line = await screen.findByTestId("merge-train-old-runner");
    expect(line.textContent).toBe(
      "Update needed The runner for fernleaf is too old to merge approved work in order; its merges go one at a time, as before, until you update the runners (Updates → Build and update runners).",
    );
  });
});

describe("Settings → This server: the two server copies (BOS-3647)", () => {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("when the other copy is down, the note says one of the two copies is not running, with no colour or signal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/api/health")) return json({ role: "leader", version: "1", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z", colour: "blue" });
        if (url.endsWith("/api/bluegreen")) return json({ enabled: true, self: "blue", colours: [{ colour: "blue", up: true, role: "leader", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z" }, { colour: "green", up: false, role: null, commit: null, startedAt: null }] });
        if (url.endsWith("/api/daily-backup")) return json({ lastAt: "2026-11-30T09:00:00.000Z", failed: null, stale: false });
        return json([]);
      }),
    );
    render(<ServerPanel />);
    const note = await screen.findByTestId("copy-down-note");
    expect(note.textContent).toMatch(/^One of the two server copies is not running/);
    expect(note.textContent).toContain("previous version is stopped on purpose and replaced at the next update");
    expect(note.textContent).toContain("15-minute watch");
    expect(note.textContent).toContain("no switch back in the app");
    expect(note.textContent).toContain("To return to an earlier version, see Go back to an earlier version");
    expect(note.textContent).toContain("in Updating and backups.");
    expect(note.textContent).not.toContain("install guide you followed");
    expect(note.querySelector("a")?.getAttribute("href")).toMatch(/\/guides\/updates-and-backups#go-back-to-an-earlier-version$/);
    expect(note.textContent).not.toContain("nothing to switch back to");
    expect(note.textContent).not.toMatch(/colour|SIGUSR2/i);
  });

  it("when this copy is not in charge and the other is down, the note says what to start, with no signal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/api/health")) return json({ role: "standby", version: "1", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z", colour: "green" });
        if (url.endsWith("/api/bluegreen")) return json({ enabled: true, self: "green", colours: [{ colour: "blue", up: true, role: "leader", commit: "abc1234def", startedAt: "2026-11-30T09:00:00.000Z" }, { colour: "green", up: false, role: "standby", commit: null, startedAt: null }] });
        if (url.endsWith("/api/daily-backup")) return json({ lastAt: "2026-11-30T09:00:00.000Z", failed: null, stale: false });
        return json([]);
      }),
    );
    render(<ServerPanel />);
    const note = await screen.findByTestId("copy-down-note");
    expect(note.textContent).toMatch(/^This copy is not in charge and the other copy is not running/);
    expect(note.textContent).not.toMatch(/colour|SIGUSR2/i);
  });
});
