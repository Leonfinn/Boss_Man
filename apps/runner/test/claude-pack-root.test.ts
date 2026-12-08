// Row 217 of engineering/untested-pure-helpers-rows-208-onward-from-4-dec (BOS-3673): the fixed
// folder the Claude pack's named volume is mounted at. The installer and the runner share this value
// (DR-050); the install and readiness logic is tested in claude-pack.test.ts. Test file only.
import { describe, expect, it } from "vitest";
import { PACK_ROOT, PACK_SOURCE } from "../src/claude-pack.js";

describe("Claude pack root", () => {
  it("is the absolute folder the named volume is mounted at", () => {
    expect(PACK_ROOT).toBe("/opt/bossman-claude");
    expect(PACK_ROOT.startsWith("/")).toBe(true);
  });

  it("is a folder, not a path with a trailing slash or a file", () => {
    expect(PACK_ROOT.endsWith("/")).toBe(false);
    expect(PACK_ROOT.includes("//")).toBe(false);
  });

  it("is a different place from the read-only source files copied from the image", () => {
    expect(PACK_ROOT).not.toBe(PACK_SOURCE);
    expect(PACK_ROOT).not.toContain(PACK_SOURCE);
  });
});
