// BOS-3273: pin the release window's fixed repo paths. These are the repo's own conventions
// (scripts/release-docs-gate.sh reads CHANGELOG.md; GitHub's workflow folder and the Release
// workflow's file), never an owner's names, and a silent change here would move the record
// line or the folder the merge gate holds on. release-window.test.ts covers the other exports.
import { describe, expect, it } from "vitest";
import { CHANGELOG_PATH, RELEASE_WORKFLOW_FILE, WORKFLOW_DIR } from "../src/services/release-window.js";

describe("release-window fixed paths", () => {
  it("reads the record line from the repo root's CHANGELOG.md", () => {
    expect(CHANGELOG_PATH).toBe("CHANGELOG.md");
  });

  it("holds on GitHub's workflow folder, with a trailing slash", () => {
    expect(WORKFLOW_DIR).toBe(".github/workflows/");
    expect(WORKFLOW_DIR.endsWith("/")).toBe(true);
  });

  it("names the Release workflow's file inside that folder", () => {
    expect(RELEASE_WORKFLOW_FILE).toBe("release.yml");
    expect(`${WORKFLOW_DIR}${RELEASE_WORKFLOW_FILE}`).toBe(".github/workflows/release.yml");
  });
});
