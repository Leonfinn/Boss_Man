// BOS-4716: unit tests for safe project-notes loading (Codex and OpenCode).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODEX_NOTES_HEADING, prepareOpencodeInstructions, readCodexProjectNotes, skippedNotesNote } from "../src/project-config.js";

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "project-notes-")));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

function repo() {
  const home = mkdtempSync(path.join(root, "case-"));
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  execFileSync("git", ["-C", cwd, "init", "-q"], { stdio: "pipe" });
  return { home, cwd };
}

describe("safe project notes loader (BOS-4716)", () => {
  it("reads Codex notes from repository root down, preferring AGENTS.override.md and ignoring parent folders outside the repository", () => {
    const at = repo();
    const sub = path.join(at.cwd, "sub");
    put(path.join(at.cwd, "AGENTS.md"), "ROOT-NOTES");
    put(path.join(sub, "AGENTS.md"), "NOT-THIS-ONE");
    put(path.join(sub, "AGENTS.override.md"), "SUB-NOTES");
    put(path.join(at.home, "AGENTS.md"), "OUTSIDE-THE-REPOSITORY");
    const loaded = readCodexProjectNotes(sub);
    expect(loaded.skipped).toEqual([]);
    expect(loaded.text).toContain(CODEX_NOTES_HEADING);
    expect(loaded.text!.indexOf("ROOT-NOTES")).toBeGreaterThan(-1);
    expect(loaded.text!.indexOf("SUB-NOTES")).toBeGreaterThan(loaded.text!.indexOf("ROOT-NOTES"));
    expect(loaded.text).not.toMatch(/NOT-THIS-ONE|OUTSIDE-THE-REPOSITORY/);
  });

  it("skips named pipes without hanging, and rejects links into .git, sibling prefix folders, /proc/self/environ and broken outside links", () => {
    const at = repo();
    execFileSync("mkfifo", [path.join(at.cwd, "AGENTS.md")]);
    expect(readCodexProjectNotes(at.cwd)).toEqual({ text: null, skipped: [] });

    rmSync(path.join(at.cwd, "AGENTS.md"));
    symlinkSync(path.join(at.cwd, ".git", "config"), path.join(at.cwd, "AGENTS.md"));
    const sibling = `${at.cwd}-sibling`;
    put(path.join(sibling, "note.md"), "SIBLING-SECRET");
    symlinkSync(path.join(sibling, "note.md"), path.join(at.cwd, "AGENTS.override.md"));
    const rejected = readCodexProjectNotes(at.cwd);
    expect(rejected.text).toBeNull();
    expect(rejected.skipped).toEqual([
      { file: "AGENTS.override.md", reason: "outside" },
      { file: "AGENTS.md", reason: "git" },
    ]);
    expect(skippedNotesNote(rejected.skipped)).toMatch(/AGENTS\.override\.md.*outside the repository.*AGENTS\.md.*\.git/);

    // Broken symlink pointing outside the repository is also reported.
    rmSync(path.join(at.cwd, "AGENTS.override.md"));
    rmSync(path.join(at.cwd, "AGENTS.md"));
    symlinkSync(path.join(at.home, "does-not-exist.md"), path.join(at.cwd, "AGENTS.md"));
    expect(readCodexProjectNotes(at.cwd)).toEqual({ text: null, skipped: [{ file: "AGENTS.md", reason: "outside" }] });
  });

  it("hands OpenCode a runner-owned copy so swapping AGENTS.md after check cannot expose another file", () => {
    const at = repo();
    const outside = path.join(at.home, "outside-secret.txt");
    writeFileSync(outside, "OUTSIDE-SWAP-SECRET-9922\n");
    put(path.join(at.cwd, "AGENTS.md"), "SAFE-BEFORE-SWAP-3311\n");
    const prepared = prepareOpencodeInstructions("{}", at.cwd);
    try {
      expect(prepared.notesDir).not.toBeNull();
      const copy = (JSON.parse(prepared.settings) as { instructions: string[] }).instructions[0]!;
      expect(copy).not.toBe(path.join(at.cwd, "AGENTS.md"));
      rmSync(path.join(at.cwd, "AGENTS.md"));
      symlinkSync(outside, path.join(at.cwd, "AGENTS.md"));
      const content = readFileSync(copy, "utf8");
      expect(content).toContain("SAFE-BEFORE-SWAP-3311");
      expect(content).not.toContain("OUTSIDE-SWAP-SECRET-9922");
    } finally {
      if (prepared.notesDir) rmSync(prepared.notesDir, { recursive: true, force: true });
    }
  });

  it("ignores parent-folder notes when the run folder is not inside a git repository", () => {
    const dir = mkdtempSync(path.join(root, "no-repo-"));
    const child = path.join(dir, "child");
    mkdirSync(child);
    put(path.join(dir, "AGENTS.md"), "ABOVE-NO-REPO-SECRET");
    expect(readCodexProjectNotes(child)).toEqual({ text: null, skipped: [] });
    const prepared = prepareOpencodeInstructions("{}", child);
    try {
      expect(prepared.notesDir).toBeNull();
      expect(JSON.parse(prepared.settings)).toEqual({});
    } finally {
      if (prepared.notesDir) rmSync(prepared.notesDir, { recursive: true, force: true });
    }
  });
});
