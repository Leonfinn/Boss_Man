// BOS-3306 (row 147 of the untested-helpers list): direct tests for SHELL_NAMES in permission-judge.ts.
// It is the one list of shells whose `-c` runs a command string, used by the `-c` scan, the interpreter
// checks and the `xargs <shell> -c` check. If it changes, all of those change together, so pin it here.
import { describe, expect, it } from "vitest";
import { SHELL_NAMES } from "../src/permission-judge.js";

// The current entries, in their current order. A change here is a deliberate change to what the judge
// treats as a shell, so it must be made in the source and in this test together.
const EXPECTED = ["sh", "bash", "rbash", "zsh", "dash", "ksh", "ash", "mksh", "fish", "tcsh", "csh"];

describe("SHELL_NAMES (row 147)", () => {
  it("is exactly the pinned list, in order", () => {
    expect(SHELL_NAMES).toBe(EXPECTED.join(" "));
    expect(SHELL_NAMES.split(" ")).toEqual(EXPECTED);
  });

  it("is one space-separated list with no blanks or duplicates", () => {
    expect(SHELL_NAMES.trim()).toBe(SHELL_NAMES);
    expect(SHELL_NAMES).not.toMatch(/\s{2}/);
    expect(EXPECTED).toHaveLength(11);
    expect(new Set(EXPECTED).size).toBe(EXPECTED.length);
    for (const name of EXPECTED) expect(name).toMatch(/^[a-z]+$/);
  });

  it("keeps the common POSIX and user shells in the list", () => {
    // The shells most commands are written for; dropping one would silently stop judging its `-c`.
    for (const name of ["sh", "bash", "zsh", "dash", "ksh", "fish"]) expect(EXPECTED).toContain(name);
  });
});
