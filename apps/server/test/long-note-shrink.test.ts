// BOS-2944 (row 56): direct tests for the note-shrinking and wording helpers that no test named before.
// Pure functions only: collapseRepeats and shrinkNote (services/long-note.ts), wrapTieWords
// (services/maintenance.ts) and noRepoFolderNote (services/no-repo-wording.ts).
import { describe, expect, it } from "vitest";
import { collapseRepeats, NOTE_KEEP_MAX, shrinkNote } from "../src/services/long-note.js";
import { wrapTieWords } from "../src/services/maintenance.js";
import { noRepoFolderNote } from "../src/services/no-repo-wording.js";
import type { TieRunner, TieServer, WrapTie } from "../src/services/update-chain.js";

describe("collapseRepeats (BOS-2944)", () => {
  it("leaves a single long line alone", () => {
    const line = "only one long line here";
    expect(collapseRepeats(line)).toBe(line);
  });

  it("leaves repeated short lines alone", () => {
    const text = "ok\nok\nok";
    expect(collapseRepeats(text)).toBe(text);
  });

  it("collapses a repeated long line to its first place with a count", () => {
    const repeat = "the same output line";
    const text = ["alpha line one", repeat, "beta line two", repeat, repeat].join("\n");
    expect(collapseRepeats(text)).toBe(["alpha line one", `${repeat} (same line ×3)`, "beta line two"].join("\n"));
  });

  it("counts a line whose trimmed length is exactly the minimum (12)", () => {
    const line = "123456789012";
    expect(line.trim().length).toBe(12);
    expect(collapseRepeats(`${line}\n${line}`)).toBe(`${line} (same line ×2)`);
  });

  it("leaves a repeated line shorter than the minimum alone", () => {
    const line = "12345678901";
    expect(line.trim().length).toBe(11);
    expect(collapseRepeats(`${line}\n${line}`)).toBe(`${line}\n${line}`);
  });

  it("treats lines that differ in whitespace as different lines", () => {
    const text = "  padded repeated line\npadded repeated line";
    expect(collapseRepeats(text)).toBe(text);
  });
});

describe("shrinkNote (BOS-2944)", () => {
  const link = "https://example.com/full-note.txt";

  it("returns null when the text fits exactly at the limit", () => {
    expect(shrinkNote("x".repeat(500), link, 500)).toBeNull();
  });

  it("returns null when the text is under the limit", () => {
    expect(shrinkNote("x".repeat(499), link, 500)).toBeNull();
  });

  it("shrinks an over-limit text, keeping the start and the end and naming the full size", () => {
    const text = "START" + "a".repeat(600) + "END";
    const out = shrinkNote(text, link, 400);
    expect(out).not.toBeNull();
    expect(out!.length).toBeLessThanOrEqual(400);
    expect(out!.startsWith("START")).toBe(true);
    expect(out!.endsWith(`END\n\nThe full ${text.length.toLocaleString("en-US")} characters are attached: ${link}`)).toBe(true);
    expect(out).toContain("characters left out here");
  });

  it("keeps the collapse when the collapsed text fits: no part is left out", () => {
    const line = "error: connection refused to database host";
    const text = Array.from({ length: 100 }, () => line).join("\n");
    const out = shrinkNote(text, link, 600);
    expect(out).not.toBeNull();
    expect(out).not.toContain("left out here");
    expect(out!.startsWith(`${line} (same line ×100)`)).toBe(true);
    expect(out).toContain(`The full ${text.length.toLocaleString("en-US")} characters are attached: ${link}`);
  });

  it("uses the default limit and never returns more than it", () => {
    const text = "z".repeat(NOTE_KEEP_MAX + 1);
    const out = shrinkNote(text, link);
    expect(out).not.toBeNull();
    expect(out!.length).toBeLessThanOrEqual(NOTE_KEEP_MAX);
    expect(out).toContain(`The full ${(NOTE_KEEP_MAX + 1).toLocaleString("en-US")} characters are attached: ${link}`);
  });
});

const serverTie = (over: Partial<TieServer> = {}): TieServer => ({
  decisionId: null,
  approvedAt: null,
  stage: "approved",
  trialEndsAt: null,
  joinedAt: "2026-11-28T10:00:00.000Z",
  joinedLive: false,
  ...over,
});
const runnerTie = (over: Partial<TieRunner> = {}): TieRunner => ({
  queuedAt: null,
  stage: "queued",
  startsAt: null,
  why: null,
  joinedAt: "2026-11-28T10:00:00.000Z",
  ...over,
});

describe("wrapTieWords (BOS-2944)", () => {
  it("says nothing was waiting when there is no tie", () => {
    expect(wrapTieWords(undefined)).toBe("Wrap-up tied to: nothing (no update was waiting)");
    expect(wrapTieWords({})).toBe("Wrap-up tied to: nothing (no update was waiting)");
  });

  it("names a server-only tie with its stage", () => {
    expect(wrapTieWords({ server: serverTie({ stage: "going-in" }) })).toBe("Wrap-up tied to: the server update (going-in)");
    expect(wrapTieWords({ server: serverTie({ stage: "handover" }) })).toBe("Wrap-up tied to: the server update (handover)");
  });

  it("names a runner-only tie with its stage", () => {
    expect(wrapTieWords({ runner: runnerTie({ stage: "queued" }) })).toBe("Wrap-up tied to: the runner update (queued)");
    expect(wrapTieWords({ runner: runnerTie({ stage: "building" }) })).toBe("Wrap-up tied to: the runner update (building)");
  });

  it("joins both in server-then-runner order", () => {
    const tie: WrapTie = { server: serverTie({ stage: "live-trial" }), runner: runnerTie({ stage: "building" }) };
    expect(wrapTieWords(tie)).toBe("Wrap-up tied to: the server update (live-trial) and the runner update (building)");
  });
});

describe("noRepoFolderNote (BOS-2944)", () => {
  it("names the run's folder and says where the result goes instead", () => {
    expect(noRepoFolderNote("/ws/Wren/ticket-1")).toBe(
      "\n\nThis run is on a ticket in a project with no code repo: it started in /ws/Wren/ticket-1, a working folder only. Nothing left there reaches the ticket: put your result in the wiki with the ticket's id, or attach it to the ticket.",
    );
  });

  it("puts the given folder in the note", () => {
    const note = noRepoFolderNote("/tmp/another-run");
    expect(note.startsWith("\n\n")).toBe(true);
    expect(note).toContain("started in /tmp/another-run");
    expect(note).toContain("wiki with the ticket's id");
  });
});
