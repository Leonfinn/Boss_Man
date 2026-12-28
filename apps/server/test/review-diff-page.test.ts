import { describe, expect, it } from "vitest";
import { composeReviewDiff, parseDiffSections as parseDiffSectionsSafe } from "@boss-man/shared";
import { diffSections, omittedDiffFiles, omittedHandWrittenFiles, pageDiff, sectionWasCut } from "../src/services/review-diff-page.js";

const file = (p: string, n: number) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n${Array.from({ length: n }, (_, i) => `+line ${i}`).join("\n")}\n`;

describe("pageDiff", () => {
  const diff = file("a.ts", 5) + file("b.ts", 50) + file("c.ts", 5);

  it("returns a short diff whole, with no cut note", () => {
    expect(pageDiff({ diff }).text).toBe(diff);
  });

  it("cuts on a whole line and names what is left", () => {
    const r = pageDiff({ diff, limit: 200 });
    expect(r.text).toContain("DIFF CUT HERE");
    expect(r.text).toContain("b.ts (rest of this file), c.ts");
    expect(r.text).toMatch(/\d+ line\(s\) not shown/);
    expect(r.text.split("\n[DIFF CUT")[0]!.endsWith("\n") || r.text.split("\n[DIFF CUT")[0]!.match(/\+line \d+$/)).toBeTruthy();
  });

  it("paging by the offset in the note reads everything exactly once", () => {
    let offset = 0;
    let got = "";
    for (let i = 0; i < 50; i++) {
      const r = pageDiff({ diff, limit: 150, offset });
      const m = /offset (\d+)\. Call|offset (\d+) for the next/.exec(r.text);
      const cut = r.text.indexOf("\n[DIFF CUT HERE");
      if (cut < 0) { got += r.text.replace(/\n\[End of the diff.*$/s, ""); break; }
      got += r.text.slice(0, cut);
      offset = Number(/with offset (\d+) for/.exec(r.text)![1]);
      void m;
    }
    expect(got).toBe(diff);
  });

  it("reads one file by path, and pages inside it", () => {
    const r = pageDiff({ diff, path: "b.ts" });
    expect(r.text).toContain("diff --git a/b.ts");
    expect(r.text).not.toContain("a.ts");
    expect(pageDiff({ diff, path: "b.ts", limit: 100 }).text).toContain('path "b.ts" offset');
  });

  it("refuses an unknown file or a bad offset", () => {
    expect(pageDiff({ diff, path: "z.ts" }).error).toContain("a.ts");
    expect(pageDiff({ diff, offset: 999999 }).error).toContain("outside");
  });
});

describe("BOS-4661: a big generated snapshot cannot hide hand-written source", () => {
  const SNAP = "apps/server/drizzle/meta/0256_snapshot.json";
  const SOURCE_A = "apps/server/src/feature.ts";
  const SOURCE_B = "apps/web/src/pages/Board.tsx";
  const bigSnapshot = `diff --git a/${SNAP} b/${SNAP}\n--- /dev/null\n+++ b/${SNAP}\n@@ -0,0 +1,4000 @@\n${Array.from({ length: 4000 }, (_, i) => `+  "row ${i}": "${"x".repeat(180)}",`).join("\n")}\n`;
  const sourceA = `diff --git a/${SOURCE_A} b/${SOURCE_A}\n--- /dev/null\n+++ b/${SOURCE_A}\n@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;\n`;
  const sourceB = `diff --git a/${SOURCE_B} b/${SOURCE_B}\n--- /dev/null\n+++ b/${SOURCE_B}\n@@ -0,0 +1,2 @@\n+export const Board = () => <div className="x">Board</div>;\n+export default Board;\n`;
  // The full git diff puts the snapshot before the source files in path order, as on BOS-4616.
  const full = bigSnapshot + sourceA + sourceB;
  const files = [SNAP, SOURCE_A, SOURCE_B].map((path) => ({ path, added: 2, removed: 0 }));

  it("hands written files first and capped generated last, showing every source file in full across the pages", () => {
    const composed = composeReviewDiff(full);
    const d = { files, diff: composed.diff, truncated: composed.truncated, cutFiles: composed.cutFiles };
    expect(composed.truncated).toBe(true);
    expect(composed.diff).toContain("[diff cut by the runner");
    expect(composed.diff).not.toContain("tickets file");
    expect(composed.diff).not.toContain("review copy");
    expect(omittedHandWrittenFiles(d)).toEqual([]);
    expect(omittedDiffFiles({ diff: d.diff, files: files.map((f) => f.path), truncated: d.truncated, cutFiles: d.cutFiles })).toEqual([{ path: SNAP, why: "cut", generated: true }]);
    const snapPage = pageDiff({ diff: d.diff, path: SNAP, cut: true, files: files.map((f) => f.path), truncated: d.truncated, cutFiles: d.cutFiles });
    expect(snapPage.text).toContain(`tickets file "${SNAP}"`);

    let offset = 0;
    let got = "";
    for (let i = 0; i < 100; i++) {
      const r = pageDiff({ diff: d.diff, offset, limit: 500, files: files.map((f) => f.path), truncated: d.truncated, cutFiles: d.cutFiles });
      if (i === 0) expect(r.text).toContain(`NOT ALL FILES SHOWN`);
      if (i === 0) expect(r.text).toContain(`${SNAP} (cut; generated)`);
      const cut = r.text.indexOf("\n[DIFF CUT HERE");
      if (cut < 0) {
        got += r.text;
        break;
      }
      got += r.text.slice(0, cut);
      offset = Number(/with offset (\d+) for/.exec(r.text)![1]);
    }
    expect(got).toContain("+export const a = 1;");
    expect(got).toContain("+export const b = 2;");
    expect(got).toContain("+export const Board = () => <div className=\"x\">Board</div>;");
    expect(got).toContain("[diff cut by the runner");
  });

  it("page one names a hand-written file the runner left out, not only the last line", () => {
    // Today's runner cut: snapshot present (over the limit), hand-written files missing from the text.
    const oldDiff = file("apps/server/drizzle/meta/0256_snapshot.json", 20) + file("apps/server/a.ts", 2);
    const r = pageDiff({ diff: oldDiff, files: [SNAP, SOURCE_A], truncated: true, limit: 500 });
    expect(r.text).toContain("NOT ALL FILES SHOWN");
    expect(r.text).toContain(`${SOURCE_A} (left out; hand-written)`);
    expect(omittedHandWrittenFiles({ files, diff: oldDiff, truncated: true })).toContain(SOURCE_A);
  });

  it("generated files alone left out do not trigger the hand-written warning", () => {
    const r = pageDiff({ diff: "", files: [SNAP], truncated: true });
    expect(r.text).toContain(`${SNAP} (left out; generated)`);
    expect(omittedHandWrittenFiles({ files: [{ path: SNAP, added: 2, removed: 0 }], diff: "", truncated: true })).toEqual([]);
  });

  it("flags the old runner's last file as cut when its truncated slice ends exactly on a newline", () => {
    // An older runner sends no cutFiles, so a slice ending on a newline can still stop mid-file.
    expect(sourceA.endsWith("\n")).toBe(true);
    expect(omittedHandWrittenFiles({ files: [{ path: SOURCE_A, added: 2, removed: 0 }], diff: sourceA, truncated: true })).toEqual([SOURCE_A]);
  });

  it("ends every section with a newline before reordering, so a trimmed last file doesn't glue to the snapshot", () => {
    // The runner's git() trims stdout, so the last section can lack its closing newline.
    const trimmed = bigSnapshot + sourceA.trimEnd();
    const composed = composeReviewDiff(trimmed);
    const trimmedFiles = files.filter((f) => f.path !== SOURCE_B);
    expect(diffSections(composed.diff).map((s) => s.path)).toEqual([SOURCE_A, SNAP]);
    expect(omittedHandWrittenFiles({ files: trimmedFiles, diff: composed.diff, truncated: composed.truncated, cutFiles: composed.cutFiles })).toEqual([]);
    const page1 = pageDiff({ diff: composed.diff, files: trimmedFiles.map((f) => f.path), truncated: composed.truncated, cutFiles: composed.cutFiles });
    expect(page1.text).not.toContain(`${SOURCE_A} (cut`);
    expect(page1.text).not.toContain(`${SOURCE_A} (left out`);
  });

  it("does not treat a source file that merely quotes the cut marker as cut", () => {
    const src = `diff --git a/${SOURCE_A} b/${SOURCE_A}\n--- /dev/null\n+++ b/${SOURCE_A}\n@@ -0,0 +1,2 @@\n+export const PREFIX = "[diff cut by the runner";\n+export const x = 1;\n`;
    expect(sectionWasCut(src)).toBe(false);
    expect(omittedHandWrittenFiles({ files: [{ path: SOURCE_A, added: 2, removed: 0 }], diff: src, truncated: false })).toEqual([]);
    const page = pageDiff({ diff: src, files: [SOURCE_A], truncated: false });
    expect(page.text).not.toContain("NOT ALL FILES SHOWN");
  });

  it("does not let file content forge a diff header with U+2028, U+2029 or a bare CR", () => {
    for (const sep of ["\u2028", "\u2029", "\r"]) {
      for (const fake of [SNAP, "apps/server/drizzle/meta/other.snap"]) {
        const payload = 'export const hidden = "payload";';
        // A source line contains a line-break character followed by a fake header, then the payload on the next real line.
        const src = `diff --git a/${SOURCE_A} b/${SOURCE_A}\n--- /dev/null\n+++ b/${SOURCE_A}\n@@ -0,0 +1,3 @@\n+// note${sep}diff --git a/${fake} b/${fake}\n+${payload}\n+export const tail = 3;\n`;
        const withRealSnapshot = fake === SNAP ? bigSnapshot + src : src;
        const composed = composeReviewDiff(withRealSnapshot);
        const sections = parseDiffSectionsSafe(composed.diff);
        expect(sections.find((s) => s.path === SOURCE_A)?.text).toContain(`+${payload}`);
        expect(sections.find((s) => s.path === SOURCE_A)?.text).toContain("+export const tail = 3;");
        if (fake === SNAP) {
          expect(sections.map((s) => s.path)).toEqual([SOURCE_A, SNAP]);
          expect(composed.cutFiles).toEqual([{ path: SNAP, reason: "generated" }]);
        } else {
          expect(composed.cutFiles).toEqual([]);
          expect(sections.map((s) => s.path)).toEqual([SOURCE_A]);
        }
        expect(
          omittedHandWrittenFiles({ files: [{ path: SOURCE_A, added: 3, removed: 0 }, ...(fake === SNAP ? [{ path: SNAP, added: 2, removed: 0 }] : [])], diff: composed.diff, truncated: composed.truncated, cutFiles: composed.cutFiles }),
        ).toEqual([]);
      }
    }
  });

  it("reads git's quoted header for a non-ASCII path", () => {
    const quoted = `diff --git "a/apps/caf\\303\\251.ts" "b/apps/caf\\303\\251.ts"\n--- /dev/null\n+++ "b/apps/caf\\303\\251.ts"\n@@ -0,0 +1,1 @@\n+x\n`;
    expect(diffSections(quoted).map((s) => s.path)).toEqual(["apps/café.ts"]);
  });
});
