// Row 219 of engineering/untested-pure-helpers-rows-208-onward-from-4-dec (BOS-3673): the fixed prompt
// the setup-token check sends (R58). checkClaude itself needs a real Claude Code child and is tested
// in claude-check.test.ts; this pins the one prompt it sends. Test file only: no source change.
import { describe, expect, it } from "vitest";
import { CHECK_PROMPT } from "../src/claude-check.js";

describe("Claude setup-token check prompt", () => {
  it("asks for the single word OK and nothing else", () => {
    expect(CHECK_PROMPT).toBe("This is a connection check. Reply with the single word OK and nothing else. Don't use any tools.");
  });

  it("is one trimmed line with no tools asked for", () => {
    expect(CHECK_PROMPT).not.toContain("\n");
    expect(CHECK_PROMPT).toBe(CHECK_PROMPT.trim());
    expect(CHECK_PROMPT.endsWith(".")).toBe(true);
    expect(CHECK_PROMPT).toContain("single word OK");
    expect(CHECK_PROMPT).toContain("Don't use any tools");
  });
});
