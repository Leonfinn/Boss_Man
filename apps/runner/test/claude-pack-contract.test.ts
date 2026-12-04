// Row 200 of engineering/untested-pure-helpers-current-list-from-24-nov (BOS-3505): the fixed contract the
// Claude pack installer and runner share (DR-050). The pack's install and readiness logic is tested in
// claude-pack.test.ts; these pin the pure source folder, pinned version and stale window it reads.
// Test file only: no source change.
import { describe, expect, it } from "vitest";
import { PACK_SOURCE, PINNED_CLAUDE_CODE, STALE_PACK_MS } from "../src/claude-pack.js";

describe("Claude pack contract (DR-050)", () => {
  it("names the read-only image folder the pinned package files come from", () => {
    expect(PACK_SOURCE.startsWith("/")).toBe(true);
    expect(PACK_SOURCE.endsWith("/bossman-claude-pack")).toBe(true);
    expect(PACK_SOURCE.endsWith("/")).toBe(false);
  });

  it("pins a three-part Claude Code version", () => {
    expect(PINNED_CLAUDE_CODE).toMatch(/^\d+\.\d+\.\d+$/);
    const [major] = PINNED_CLAUDE_CODE.split(".").map(Number);
    expect(major).toBeGreaterThanOrEqual(2);
  });

  it("treats a pack folder with no READY marker as abandoned after one hour", () => {
    expect(STALE_PACK_MS).toBe(60 * 60_000);
    expect(STALE_PACK_MS).toBe(3_600_000);
  });
});
