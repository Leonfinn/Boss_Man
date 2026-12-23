// BOS-3567: the pure parts of the main re-run (mainRerunCommand, rerunVerdict, sameFile, allWithin). A wrong verdict turns main red
// or hides a real failure, so each rule is pinned, including the "never red on unclear" ones.
import { describe, expect, it } from "vitest";
import { CANT_RERUN_EXIT } from "../src/services/ci-flake.js";
import { allWithin, isMainRerun, MAIN_RERUN_MARK, mainRerunCommand, mainRerunFiles, mainTouchesTests, rerunVerdict, sameFile } from "../src/services/main-rerun.js";

describe("mainRerunCommand", () => {
  const at = new Date("2026-12-04T14:00:00.000Z");
  const files = ["apps/server/test/a.test.ts", "apps/web/test/b.test.tsx"];

  it("starts with the mark and carries the files and asked lines", () => {
    const lines = mainRerunCommand(files, at).split("\n");
    expect(lines[0]).toBe(MAIN_RERUN_MARK);
    expect(lines[1]).toBe(`# files: ${files.join(" ")}`);
    expect(lines[2]).toBe("# asked: 2026-12-04T14:00:00.000Z");
    expect(lines.length).toBeGreaterThan(3);
  });

  it("is recognised as a main re-run and round-trips through mainRerunFiles", () => {
    const cmd = mainRerunCommand(files, at);
    expect(isMainRerun({ command: cmd })).toBe(true);
    expect(mainRerunFiles(cmd)).toEqual(files);
  });

  it("a different request time gives a different command", () => {
    expect(mainRerunCommand(files, at)).not.toBe(mainRerunCommand(files, new Date(at.getTime() + 1000)));
  });
});

describe("rerunVerdict", () => {
  it("0 is passed and 1 is failed", () => {
    expect(rerunVerdict(0, false)).toBe("passed");
    expect(rerunVerdict(1, false)).toBe("failed");
  });

  it("a time-out is unclear whatever the exit code", () => {
    expect(rerunVerdict(0, true)).toBe("unclear");
    expect(rerunVerdict(1, true)).toBe("unclear");
    expect(rerunVerdict(null, true)).toBe("unclear");
  });

  it("no exit code, the can't-rerun code and any other code are unclear, never failed", () => {
    expect(rerunVerdict(null, false)).toBe("unclear");
    expect(rerunVerdict(CANT_RERUN_EXIT, false)).toBe("unclear");
    for (const code of [2, 3, 127, 137, 143, -1]) expect(rerunVerdict(code, false)).toBe("unclear");
  });
});

describe("sameFile", () => {
  it("matches equal paths", () => {
    expect(sameFile("apps/server/test/a.test.ts", "apps/server/test/a.test.ts")).toBe(true);
  });

  it("matches by path suffix either way", () => {
    expect(sameFile("test/a.test.ts", "apps/server/test/a.test.ts")).toBe(true);
    expect(sameFile("apps/server/test/a.test.ts", "test/a.test.ts")).toBe(true);
  });

  it("does not match a partial file name or a different file", () => {
    expect(sameFile("xa.test.ts", "test/a.test.ts")).toBe(false);
    expect(sameFile("apps/server/test/xa.test.ts", "a.test.ts")).toBe(false);
    expect(sameFile("test/a.test.ts", "test/b.test.ts")).toBe(false);
  });
});

describe("mainTouchesTests", () => {
  it("matches a failing test by path suffix and ignores unrelated main files", () => {
    expect(mainTouchesTests(["apps/site/test/site.test.ts"], ["apps/site/test/site.test.ts"])).toBe(true);
    expect(mainTouchesTests(["test/site.test.ts"], ["apps/site/test/site.test.ts"])).toBe(true);
    expect(mainTouchesTests(["apps/server/src/a.ts", "docs/a.md"], ["apps/site/test/site.test.ts"])).toBe(false);
    expect(mainTouchesTests([], ["apps/site/test/site.test.ts"])).toBe(false);
  });
});

describe("allWithin", () => {
  it("is false for an empty list, even against an empty or full list", () => {
    expect(allWithin([], [])).toBe(false);
    expect(allWithin([], ["apps/server/test/a.test.ts"])).toBe(false);
  });

  it("is true when every file is among the others, by suffix", () => {
    expect(allWithin(["test/a.test.ts", "test/b.test.ts"], ["apps/server/test/a.test.ts", "apps/server/test/b.test.ts", "c.test.ts"])).toBe(true);
  });

  it("is false when one file is missing", () => {
    expect(allWithin(["test/a.test.ts", "test/z.test.ts"], ["apps/server/test/a.test.ts"])).toBe(false);
    expect(allWithin(["test/a.test.ts"], [])).toBe(false);
  });
});
