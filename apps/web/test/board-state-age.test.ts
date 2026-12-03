import { describe, expect, it } from "vitest";
import { boardToCsv, oldestAge, stateAge } from "../src/pages/Board";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

describe("stateAge", () => {
  it("shows hours under a day and days after", () => {
    expect(stateAge({ systemState: "in_progress", stateChangedAt: ago(5) }, NOW)?.label).toBe("5 h in progress");
    expect(stateAge({ systemState: "review", stateChangedAt: ago(49) }, NOW)?.label).toBe("2 d in review");
  });
  it("says 'under an hour' for a card under an hour, never '0 h'; 1 h and more print as before", () => {
    expect(stateAge({ systemState: "review", stateChangedAt: ago(0.5) }, NOW)?.label).toBe("under an hour in review");
    expect(oldestAge([{ systemState: "review", stateChangedAt: ago(0.2) }], NOW)).toBe("oldest under an hour");
    expect(oldestAge([{ systemState: "review", stateChangedAt: ago(1) }], NOW)).toBe("oldest 1 h");
  });
  it("marks cards past 3 days only", () => {
    expect(stateAge({ systemState: "review", stateChangedAt: ago(72) }, NOW)?.old).toBe(false);
    expect(stateAge({ systemState: "blocked", stateChangedAt: ago(73) }, NOW)?.old).toBe(true);
  });
  it("shows nothing for backlog, done or a missing time", () => {
    expect(stateAge({ systemState: "done", stateChangedAt: ago(100) }, NOW)).toBeNull();
    expect(stateAge({ systemState: "backlog", stateChangedAt: ago(100) }, NOW)).toBeNull();
    expect(stateAge({ systemState: "review" }, NOW)).toBeNull();
  });
});

describe("oldestAge", () => {
  it("names the longest-sitting card", () => {
    expect(oldestAge([{ systemState: "review", stateChangedAt: ago(5) }, { systemState: "review", stateChangedAt: ago(100) }], NOW)).toBe("oldest 4 d");
    expect(oldestAge([{ systemState: "done", stateChangedAt: ago(5) }], NOW)).toBeNull();
  });
});

describe("board CSV", () => {
  it("has a Days in state column", () => {
    const rows = boardToCsv([{ t: { id: "x", title: "T", systemState: "backlog" } as never, column: "Backlog", assignee: "", ref: "" }]).split("\r\n");
    expect(rows[0]!.endsWith(",Days in state,Build,Waiting on this")).toBe(true);
  });
});
