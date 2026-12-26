import { describe, expect, it } from "vitest";
import { quotedFiles, uncommittedNotice } from "../src/uncommitted-notice";

// BOS-4619: the ticket page's Changes view includes files from the working copy that aren't on the branch. Its warning
// names them, and never tells the author to commit the merge's foreign files (BOS-1231).

describe("uncommitted notice on the ticket page (BOS-4619)", () => {
  it("is empty when clean, absent or an older runner sends no list", () => {
    expect(uncommittedNotice(undefined)).toBe("");
    expect(uncommittedNotice({ files: [] })).toBe("");
    expect(uncommittedNotice({ files: [], foreign: [] })).toBe("");
  });

  it("names uncommitted files and says to commit or remove them", () => {
    const text = uncommittedNotice({ files: ["src/a.ts", "notes/todo.md"] });
    expect(text).toContain('"src/a.ts"');
    expect(text).toContain('"notes/todo.md"');
    expect(text).toMatch(/uncommitted changes/);
    expect(text).toMatch(/don't approve/);
    expect(text).toMatch(/commits or removes them/);
  });

  it("names foreign files as not this ticket's work and never tells the author to commit them", () => {
    const text = uncommittedNotice({ files: [], foreign: ["src/other-ticket.ts"] });
    expect(text).toContain('"src/other-ticket.ts"');
    expect(text).toMatch(/newer commits on the branch, not this ticket/);
    expect(text).not.toMatch(/commit or remove/);
    expect(text).not.toMatch(/uncommitted changes/);
  });

  it("names files the reflogs can't settle as differing from the branch", () => {
    const text = uncommittedNotice({ files: ["src/undo.ts"], foreign: ["src/undo.ts"] });
    expect(text).toContain('"src/undo.ts"');
    expect(text).toMatch(/differ from its branch/);
    expect(text).toMatch(/don't approve until the copy matches the branch/);
    expect(text).not.toMatch(/commit or remove/);
    expect(text).not.toMatch(/commits or removes/);
  });

  it("says not to commit files in a copy that fell behind its branch", () => {
    const text = uncommittedNotice({ files: ["src/a.ts"], foreign: ["src/other-ticket.ts"] });
    expect(text).toContain('"src/a.ts"');
    expect(text).toContain('"src/other-ticket.ts"');
    expect(text).toMatch(/older commit than its branch/);
    expect(text).toMatch(/don't commit them/);
  });

  it("quotes names so a newline can't start a line of its own, and caps the list", () => {
    expect(quotedFiles(["a\nb.ts"])).toBe('"a\\nb.ts"');
    const many = Array.from({ length: 12 }, (_, i) => `file${i}.ts`);
    expect(quotedFiles(many)).toBe('"file0.ts", "file1.ts", "file2.ts", "file3.ts", "file4.ts", "file5.ts", "file6.ts", "file7.ts", "file8.ts", "file9.ts" and 2 more');
  });
});
